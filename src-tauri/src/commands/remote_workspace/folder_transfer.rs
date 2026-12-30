//! A directory is a single cancellable task. Validate every source name before
//! creating anything, then stream one file at a time to a private staging tree.
use super::{err, files, transfer_step, CancellationToken, SftpSession};
use std::path::{Component, Path};
use std::sync::Arc;
use tokio::{
    fs,
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
};

fn check_cancel(cancel: &CancellationToken) -> Result<(), String> {
    if cancel.is_cancelled() {
        return Err("传输已取消".into());
    }
    Ok(())
}

fn check_name(name: &str) -> Result<(), String> {
    // SFTP names must remain one component even on a Windows client. Reject
    // aliases, alternate data streams, reserved devices and ambiguous suffixes.
    if !files::valid_name(name) || name.chars().any(char::is_control) {
        return Err("目录中包含无效的路径名称。".into());
    }
    if cfg!(windows) {
        let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
        let device = matches!(stem.as_str(), "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$")
            || stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(|n| {
                matches!(n, "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            });
        if device || name.ends_with(['.', ' ']) || name.contains([':', '*', '?', '"', '<', '>', '|']) {
            return Err(format!("Windows 不支持此名称：{name}"));
        }
    }
    Ok(())
}

fn check_roots(local: &Path, remote: &str) -> Result<(), String> {
    if !local.is_absolute() || local.components().any(|c| c == Component::ParentDir) {
        return Err("请选择完整的本地目录路径。".into());
    }
    check_name(local.file_name().and_then(|s| s.to_str()).unwrap_or_default())?;
    check_name(files::split_entry(remote)?.1)
}

async fn local_info(path: &Path) -> Result<(bool, u64), String> {
    let m = fs::symlink_metadata(path).await.map_err(err)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(format!("目录传输不跟随链接或重解析点：{}", path.display()));
        }
    }
    if !m.is_file() && !m.is_dir() {
        return Err(format!("目录传输不支持链接或特殊文件：{}", path.display()));
    }
    Ok((m.is_dir(), m.len()))
}

struct Item {
    relative: String,
    directory: bool,
    expected: Option<u64>,
}

#[derive(Default)]
struct Plan {
    items: Vec<Item>,
    total: u64,
    name_bytes: usize,
}

impl Plan {
    fn push(&mut self, relative: String, directory: bool, expected: Option<u64>) -> Result<(), String> {
        self.name_bytes += relative.len();
        if self.items.len() >= 50_000 || self.name_bytes > 16 * 1024 * 1024 || relative.split('/').count() > 128 {
            return Err("目录项过多或层级过深，请分批传输。".into());
        }
        if !directory {
            self.total = self.total.checked_add(expected.unwrap_or_default()).ok_or("文件总大小超出范围。")?;
        }
        self.items.push(Item { relative, directory, expected });
        Ok(())
    }
}

async fn upload_plan(cancel: &CancellationToken, local: &Path) -> Result<Plan, String> {
    let mut plan = Plan::default();
    let mut stack = vec![String::new()];
    while let Some(prefix) = stack.pop() {
        let dir = if prefix.is_empty() { local.to_owned() } else { local.join(prefix.trim_end_matches('/')) };
        if !transfer_step(cancel, local_info(&dir)).await?.0 {
            return Err("请选择要上传的目录。".into());
        }
        let mut entries = transfer_step(cancel, fs::read_dir(dir)).await?;
        while let Some(entry) = transfer_step(cancel, entries.next_entry()).await? {
            let name = entry.file_name().into_string().map_err(|_| "本地文件名不是有效的 UTF-8。")?;
            check_name(&name)?;
            let relative = format!("{prefix}{name}");
            let (directory, size) = transfer_step(cancel, local_info(&entry.path())).await?;
            if directory {
                stack.push(format!("{relative}/"));
            }
            plan.push(relative, directory, Some(size))?;
        }
    }
    Ok(plan)
}

async fn download_plan(mut tree: files::Tree, remote: &str) -> Result<Plan, String> {
    let mut plan = Plan::default();
    while let Some((path, attrs)) = tree.next().await? {
        if path == remote {
            if !attrs.is_dir() {
                return Err("请选择要下载的目录。".into());
            }
            continue;
        }
        check_name(files::split_entry(&path)?.1)?;
        plan.push(path[remote.len() + 1..].to_string(), attrs.is_dir(), attrs.size)?;
    }
    Ok(plan)
}

async fn copy(
    cancel: &CancellationToken,
    buf: &mut [u8],
    from: &mut (impl AsyncRead + Unpin),
    to: &mut (impl AsyncWrite + Unpin),
    expected: Option<u64>,
    report: &mut impl FnMut(u64),
) -> Result<(), String> {
    let mut copied = 0u64;
    loop {
        let n = transfer_step(cancel, from.read(buf)).await?;
        copied += n as u64;
        if expected.is_some_and(|size| copied > size || (n == 0 && copied != size)) {
            return Err("传输时源文件大小已改变，请重新传输。".into());
        }
        if n == 0 {
            return Ok(());
        }
        transfer_step(cancel, to.write_all(&buf[..n])).await?;
        report(n as u64);
    }
}

async fn upload_tree(
    sftp: &SftpSession,
    cancel: &CancellationToken,
    local: &Path,
    remote: &str,
    items: &[Item],
    mut report: impl FnMut(u64),
) -> Result<(), String> {
    let canonical = transfer_step(cancel, fs::canonicalize(local)).await?;
    let (parent, _) = files::split_entry(remote)?;
    let staging = format!("{parent}/.milierx-{}.part", uuid::Uuid::new_v4());
    check_cancel(cancel)?;
    sftp.create_dir(staging.as_str()).await.map_err(err)?;
    let mut created = vec![(staging.clone(), true)];
    let result = async {
        let mut buf = vec![0; 65536];
        for item in items {
            let source = local.join(&item.relative);
            let target = format!("{staging}/{}", item.relative);
            check_cancel(cancel)?;
            if item.directory {
                sftp.create_dir(&target).await.map_err(err)?;
                created.push((target, true));
                continue;
            }
            if transfer_step(cancel, local_info(&source)).await?.0
                || !transfer_step(cancel, fs::canonicalize(&source)).await?.starts_with(&canonical)
            {
                return Err("本地源文件已更改，请重试。".into());
            }
            let mut from = transfer_step(cancel, fs::File::open(&source)).await?;
            // Wait for exclusive create to complete so cleanup knows exactly
            // which files belong to this task even if cancellation races it.
            let mut to = files::create(sftp, &target, files::permissions(0o600)).await?;
            created.push((target, false));
            copy(cancel, &mut buf, &mut from, &mut to, item.expected, &mut report).await?;
            transfer_step(cancel, to.close()).await?;
        }
        transfer_step(cancel, files::absent(sftp, remote)).await?;
        // Standard SFTP RENAME, never the replacing posix-rename extension.
        sftp.rename(staging.as_str(), remote).await.map_err(err)
    }
    .await;
    if let Err(error) = result {
        if files::cleanup(sftp, created).await.is_err() {
            return Err(format!("{error}。未能完全清理临时目录：{staging}"));
        }
        return Err(error);
    }
    Ok(())
}

async fn download_tree(
    sftp: &SftpSession,
    cancel: &CancellationToken,
    local: &Path,
    remote: &str,
    items: &[Item],
    mut report: impl FnMut(u64),
) -> Result<(), String> {
    let parent = local.parent().ok_or("本地目录路径无效。")?.to_owned();
    let staging = tokio::task::spawn_blocking(move || tempfile::Builder::new().prefix(".milierx-").tempdir_in(parent))
        .await
        .map_err(err)?
        .map_err(err)?;
    let mut buf = vec![0; 65536];
    for item in items {
        check_cancel(cancel)?;
        let target = staging.path().join(&item.relative);
        if item.directory {
            fs::create_dir(target).await.map_err(err)?;
            continue;
        }
        let source = format!("{remote}/{}", item.relative);
        if !transfer_step(cancel, sftp.symlink_metadata(&source)).await?.is_regular() {
            return Err("远程源文件已更改，请重试。".into());
        }
        let mut from = sftp.open(source).await.map_err(err)?;
        let mut to = fs::OpenOptions::new().write(true).create_new(true).open(target).await.map_err(err)?;
        copy(cancel, &mut buf, &mut from, &mut to, item.expected, &mut report).await?;
        transfer_step(cancel, from.close()).await?;
        transfer_step(cancel, to.sync_all()).await?;
    }
    check_cancel(cancel)?;
    commit(staging.path(), local).await?;
    // The original path is no longer ours after the move.
    let _ = staging.keep();
    Ok(())
}

async fn commit(staging: &Path, local: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        super::commit_download(
            staging.to_str().ok_or("临时路径无效。")?,
            local.to_str().ok_or("本地路径无效。")?,
            false,
        )
        .await
    }
    #[cfg(not(windows))]
    {
        // POSIX rename accepts an existing empty directory. Reserve it with
        // exclusive mkdir first, so an existing target cannot be merged.
        fs::create_dir(local).await.map_err(err)?;
        if let Err(e) = fs::rename(staging, local).await {
            let _ = fs::remove_dir(local).await;
            return Err(err(e));
        }
        Ok(())
    }
}

pub(super) async fn run(
    sftp: &Arc<SftpSession>,
    cancel: &CancellationToken,
    local: &str,
    remote: &str,
    upload: bool,
    mut report: impl FnMut(u64, u64),
) -> Result<(), String> {
    let local = Path::new(local);
    check_roots(local, remote)?;
    let plan = if upload {
        transfer_step(cancel, files::absent(sftp, remote)).await?;
        upload_plan(cancel, local).await?
    } else {
        if transfer_step(cancel, fs::try_exists(local)).await? {
            return Err("本地目标已存在，请选择其他目录。".into());
        }
        let tree = files::Tree::new(sftp.clone(), cancel.clone(), remote.to_owned());
        download_plan(tree, remote).await?
    };
    report(0, plan.total);
    let mut done = 0;
    let update = |n| {
        done += n;
        report(done, plan.total);
    };
    if upload {
        upload_tree(sftp, cancel, local, remote, &plan.items, update).await
    } else {
        download_tree(sftp, cancel, local, remote, &plan.items, update).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_names_are_single_portable_components() {
        for name in ["", ".", "..", "a/b", r"a\b", "\0", "a\nb"] {
            assert!(check_name(name).is_err());
        }
        if cfg!(windows) {
            for name in ["C:", "file:stream", "nUl.txt", "com¹", "LPT2 ", "bad.", "bad?", "conout$"] {
                assert!(check_name(name).is_err());
            }
        }
        for name in [".env", "中文 目录", "example.txt"] {
            check_name(name).unwrap();
        }
    }

    #[tokio::test]
    async fn plans_nested_folders_dotfiles_and_cancellation() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir_all(tmp.path().join("a/empty")).await.unwrap();
        fs::write(tmp.path().join("a/.env"), b"abc").await.unwrap();
        let cancel = CancellationToken::new();
        let plan = upload_plan(&cancel, tmp.path()).await.unwrap();
        assert_eq!(plan.total, 3);
        assert_eq!(plan.items.len(), 3);
        assert!(plan.items.iter().any(|i| i.directory && i.relative == "a/empty"));
        assert!(plan.items.iter().any(|i| !i.directory && i.relative == "a/.env"));
        cancel.cancel();
        assert!(upload_plan(&cancel, tmp.path()).await.is_err());
    }

    #[tokio::test]
    async fn commit_does_not_replace_a_concurrent_destination() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("stage");
        let target = tmp.path().join("taken");
        fs::create_dir(&source).await.unwrap();
        fs::create_dir(&target).await.unwrap();
        fs::write(source.join("data"), b"abc").await.unwrap();
        assert!(commit(&source, &target).await.is_err());
        assert!(source.join("data").is_file());
        assert!(!target.join("data").exists());
        let free = tmp.path().join("free");
        commit(&source, &free).await.unwrap();
        assert_eq!(fs::read(free.join("data")).await.unwrap(), b"abc");
    }
}
