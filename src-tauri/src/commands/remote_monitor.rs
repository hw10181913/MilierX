use std::{collections::BTreeMap, time::Duration};

use russh::ChannelMsg;
use serde::Serialize;

use super::{PendingChannel, SshHandle};

pub(super) const SAMPLE_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const LINUX_PROBE: &str = include_str!("remote_monitor.sh");

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    system: String,
    timezone: String,
    uptime_seconds: f64,
    cpu: BTreeMap<String, Cpu>,
    memory: Memory,
    network: BTreeMap<String, Counters>,
    disks: BTreeMap<String, Counters>,
    filesystems: Vec<Filesystem>,
}

#[derive(Serialize)]
struct Cpu {
    total: u64,
    idle: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Memory {
    total: u64,
    used: u64,
    reclaimable: u64,
    free: u64,
}

// Receive/transmit for network interfaces, read/write for block devices.
#[derive(Serialize)]
struct Counters {
    input: u64,
    output: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Filesystem {
    mount: String,
    filesystem: String,
    total: u64,
    used: u64,
    available: u64,
    percent: u64,
}

pub(super) async fn collect(handle: &SshHandle) -> Result<Snapshot, String> {
    let channel = handle.channel_open_session().await.map_err(|_| "无法打开 SSH 监控通道")?;
    let mut pending = PendingChannel(Some(channel));
    let channel = pending.0.as_mut().expect("monitoring channel");
    let script = LINUX_PROBE.replace("\r\n", "\n").replace('\'', "'\\''");
    channel.exec(true, format!("exec sh -c '{script}'")).await.map_err(|_| "无法启动 Linux 系统监控")?;
    channel.eof().await.map_err(|_| "SSH 监控通道已关闭")?;

    let mut output = Vec::new();
    let mut exit_status = None;
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Data { data } => {
                if output.len().saturating_add(data.len()) > MAX_OUTPUT_BYTES {
                    return Err("Linux 监控输出超过大小限制".into());
                }
                output.extend_from_slice(&data);
            }
            ChannelMsg::Failure => return Err("SSH 服务端拒绝了监控请求".into()),
            ChannelMsg::ExitStatus { exit_status: status } => exit_status = Some(status),
            ChannelMsg::Close | ChannelMsg::ExitSignal { .. } => break,
            _ => {}
        }
    }
    match exit_status {
        Some(0) => parse(&String::from_utf8_lossy(&output)).ok_or_else(|| "Linux 系统监控返回了不完整的数据".into()),
        Some(42) => Err("系统监控仅支持提供 /proc 的 Linux 主机".into()),
        Some(43) => Err("当前 SSH 用户无法读取 Linux 系统指标".into()),
        _ => Err("Linux 系统监控命令未完成，请确认服务端允许 SSH 执行命令".into()),
    }
}

fn fields<const N: usize>(mut line: &str) -> Option<([&str; N], &str)> {
    let mut values = [""; N];
    for value in &mut values {
        line = line.trim_start();
        if line.is_empty() {
            return None;
        }
        let end = line.find(char::is_whitespace).unwrap_or(line.len());
        (*value, line) = line.split_at(end);
    }
    Some((values, line.trim_start()))
}

fn cpu(line: &str) -> Option<(&str, Cpu)> {
    let ([name], values) = fields(line)?;
    let id = name.strip_prefix("cpu")?;
    if !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    // guest and guest_nice are already part of user and nice.
    let ticks = values.split_whitespace().take(8).map(str::parse::<u64>).collect::<Result<Vec<_>, _>>().ok()?;
    let idle = ticks.get(3)?.checked_add(*ticks.get(4).unwrap_or(&0))?;
    let total = ticks.into_iter().try_fold(0_u64, u64::checked_add)?;
    Some((name, Cpu { total, idle }))
}

fn memory(input: &[&str]) -> Option<Memory> {
    let values: BTreeMap<_, _> = input
        .iter()
        .filter_map(|line| {
            let (name, value) = line.split_once(':')?;
            Some((name, value.split_whitespace().next()?.parse::<u64>().ok()?.checked_mul(1024)?))
        })
        .collect();
    let total = *values.get("MemTotal")?;
    let free = (*values.get("MemFree")?).min(total);
    let get = |key| values.get(key).copied().unwrap_or_default();
    let available = values
        .get("MemAvailable")
        .copied()
        .unwrap_or_else(|| {
            free.saturating_add(
                get("Buffers")
                    .saturating_add(get("Cached"))
                    .saturating_add(get("SReclaimable"))
                    .saturating_sub(get("Shmem")),
            )
        })
        .clamp(free, total);
    (total > 0).then_some(Memory { total, used: total - available, reclaimable: available - free, free })
}

fn network(line: &str) -> Option<(&str, Counters)> {
    let (name, data) = line.rsplit_once(':')?;
    let name = name.trim();
    if name == "lo" || name.is_empty() {
        return None;
    }
    let ([rx, _, _, _, _, _, _, _, tx], _) = fields(data)?;
    Some((name, Counters { input: rx.parse().ok()?, output: tx.parse().ok()? }))
}

fn disk(line: &str) -> Option<(&str, Counters)> {
    let ([name, _, _, read, _, _, _, written], _) = fields(line)?;
    let bytes = |value: &str| value.parse::<u64>().ok()?.checked_mul(512);
    Some((name, Counters { input: bytes(read)?, output: bytes(written)? }))
}

fn filesystem(line: &str, has_type: bool) -> Option<Filesystem> {
    let ([_device], rest) = fields(line)?;
    let (kind, columns) = if has_type {
        let ([kind], columns) = fields(rest)?;
        (kind, columns)
    } else {
        ("", rest)
    };
    let ([total, used, available, percent], mount) = fields(columns)?;
    if !mount.starts_with('/') || matches!(kind, "tmpfs" | "devtmpfs" | "squashfs" | "efivarfs" | "ramfs") {
        return None;
    }
    let bytes = |value: &str| value.parse::<u64>().ok()?.checked_mul(1024);
    let total = bytes(total)?;
    (total > 0).then_some(Filesystem {
        mount: mount.into(),
        filesystem: kind.into(),
        total,
        used: bytes(used)?,
        available: if available.starts_with('-') { 0 } else { bytes(available)? },
        percent: percent.strip_suffix('%')?.parse().ok()?,
    })
}

fn parse(output: &str) -> Option<Snapshot> {
    let mut sections: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut lines = output.lines().skip_while(|line| *line != "MILIERX_MONITOR_V1");
    lines.next()?;
    let mut section = "";
    let mut complete = false;
    for line in lines {
        if line == "@end" {
            complete = true;
            break;
        }
        if let Some(name) = line.strip_prefix('@') {
            section = name;
        } else if !line.trim().is_empty() {
            sections.entry(section).or_default().push(line.trim());
        }
    }
    if !complete {
        return None;
    }
    let rows = |section| sections.get(section).map(Vec::as_slice).unwrap_or_default();
    let uptime_seconds = rows("uptime").first()?.split_whitespace().next()?.parse::<f64>().ok()?;
    let cpu: BTreeMap<_, _> =
        rows("cpu").iter().filter_map(|line| cpu(line)).map(|(name, counters)| (name.to_owned(), counters)).collect();
    if !uptime_seconds.is_finite() || uptime_seconds < 0.0 || !cpu.contains_key("cpu") {
        return None;
    }
    let mut mounts = BTreeMap::new();
    for (name, has_type) in [("filesystems", true), ("filesystems-plain", false)] {
        for disk in rows(name).iter().filter_map(|line| filesystem(line, has_type)) {
            mounts.entry(disk.mount.clone()).or_insert(disk);
        }
    }
    let system = rows("system");
    let display = |value: &str| value.chars().filter(|ch| !ch.is_control()).take(256).collect();
    let name = system.first().copied().unwrap_or("Linux").trim_matches(['"', '\'']);
    Some(Snapshot {
        system: display(name),
        timezone: display(system.get(1).copied().unwrap_or_default()),
        uptime_seconds,
        cpu,
        memory: memory(rows("memory"))?,
        network: rows("network")
            .iter()
            .filter_map(|line| network(line))
            .map(|(name, counters)| (name.to_owned(), counters))
            .collect(),
        disks: rows("disk")
            .iter()
            .filter_map(|line| disk(line))
            .map(|(name, counters)| (name.to_owned(), counters))
            .collect(),
        filesystems: mounts.into_values().collect(),
    })
}
