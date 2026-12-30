//! File-pane mutations use the existing SFTP session. No shell or local staging files.
use super::{err, transfer_step};
use russh_sftp::{
    client::{error::Error, fs::File, SftpSession},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use std::{
    io::{self, BufWriter, Write},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    runtime::Handle,
};
use tokio_util::sync::CancellationToken;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

pub(super) fn valid_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..") && !name.contains(['/', '\\', '\0'])
}

// Only entries under a listed absolute directory can be modified. This also
// keeps a malformed READDIR reply from supplying a path outside the selection.
pub(super) fn split_entry(path: &str) -> Result<(&str, &str), String> {
    if !path.starts_with('/') || !path[1..].split('/').all(valid_name) {
        return Err("请选择有效的远程文件或目录，不能操作根目录。".into());
    }
    Ok(path.rsplit_once('/').unwrap())
}

fn mode(value: &str) -> Result<u32, String> {
    if !(3..=4).contains(&value.len()) || !value.bytes().all(|b| matches!(b, b'0'..=b'7')) {
        return Err("请输入三位或四位八进制权限，例如 644 或 0755。".into());
    }
    u32::from_str_radix(value, 8).map_err(err)
}

pub(super) fn permissions(bits: u32) -> FileAttributes {
    FileAttributes { permissions: Some(bits), ..FileAttributes::empty() }
}

pub(super) async fn absent(sftp: &SftpSession, path: &str) -> Result<(), String> {
    match sftp.symlink_metadata(path).await {
        Err(Error::Status(status)) if status.status_code == StatusCode::NoSuchFile => Ok(()),
        Err(error) => Err(err(error)),
        Ok(_) => Err(format!("目标已存在，请更换名称：{path}")),
    }
}

pub(super) async fn create(sftp: &SftpSession, path: &str, attrs: FileAttributes) -> Result<File, String> {
    sftp.open_with_flags_and_attributes(path, OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE, attrs)
        .await
        .map_err(err)
}

// Unwind only successful, exclusive creates. Never walk a failed destination
// or remove files created by another client.
pub(super) async fn cleanup(sftp: &SftpSession, created: Vec<(String, bool)>) -> Result<(), String> {
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut failure = None;
        for (path, dir) in created.into_iter().rev() {
            let removed = if dir { sftp.remove_dir(path).await } else { sftp.remove_file(path).await };
            if let Err(error) = removed {
                failure = Some(err(error));
            }
        }
        failure.map_or(Ok(()), Err)
    })
    .await
    .map_err(err)?
}

fn outside_source(source: &str, target: &str) -> Result<(), String> {
    if source == target || target.strip_prefix(source).is_some_and(|rest| rest.starts_with('/')) {
        return Err("目标不能是原位置或其子目录。".into());
    }
    Ok(())
}

async fn canonical_dir(sftp: &SftpSession, cancel: &CancellationToken, parent: &str) -> Result<String, String> {
    let dir = transfer_step(cancel, sftp.canonicalize(if parent.is_empty() { "/" } else { parent }))
        .await?
        .into_string()
        .map_err(err)?;
    if dir == "/" {
        return Ok(String::new());
    }
    split_entry(&dir)?;
    Ok(dir)
}

pub(super) async fn mutate(
    sftp: Arc<SftpSession>,
    cancel: &CancellationToken,
    operation: &str,
    path: &str,
    target: Option<&str>,
) -> Result<(), String> {
    let (parent, name) = split_entry(path)?;
    match operation {
        "mkdir" => transfer_step(cancel, sftp.create_dir(path)).await,
        "createFile" => {
            transfer_step(cancel, absent(&sftp, path)).await?;
            create(&sftp, path, FileAttributes::empty()).await?.close().await.map_err(err)
        }
        "chmod" => {
            let attrs = permissions(mode(target.unwrap_or_default())?);
            if transfer_step(cancel, sftp.symlink_metadata(path)).await?.is_symlink() {
                return Err("不能通过符号链接修改目标权限。".into());
            }
            transfer_step(cancel, sftp.set_metadata(path, attrs)).await
        }
        "removeFile" => transfer_step(cancel, sftp.remove_file(path)).await,
        "removeDir" => transfer_step(cancel, sftp.remove_dir(path)).await,
        "rename" | "copy" | "compress" => {
            let target = target.ok_or("缺少目标路径")?;
            let (to, leaf) = split_entry(target)?;
            let from = canonical_dir(&sftp, cancel, parent).await?;
            let to = if to == parent { from.clone() } else { canonical_dir(&sftp, cancel, to).await? };
            let source = format!("{from}/{name}");
            let target = format!("{to}/{leaf}");
            outside_source(&source, &target)?;
            transfer_step(cancel, absent(&sftp, &target)).await?;
            if operation == "rename" {
                // SFTP v3 RENAME rejects existing names. Never use posix_rename here.
                return transfer_step(cancel, sftp.rename(source, target)).await;
            }
            let stage = format!("{to}/.milierx-{}.part", uuid::Uuid::new_v4());
            let tree = Tree::new(sftp.clone(), cancel.clone(), source);
            let mut created = Vec::new();
            let result = async {
                if operation == "compress" {
                    let output = create(&sftp, &stage, permissions(0o600)).await?;
                    created.push((stage.clone(), false));
                    tokio::task::spawn_blocking(move || compress(tree, output)).await.map_err(err)??;
                } else {
                    copy(tree, &stage, &mut created).await?;
                }
                transfer_step(cancel, absent(&sftp, &target)).await?;
                sftp.rename(&stage, &target).await.map_err(err)
            }
            .await;
            if let Err(error) = result {
                if cleanup(&sftp, created).await.is_err() {
                    return Err(format!("{error}。未能完全清理临时文件：{stage}"));
                }
                return Err(error);
            }
            Ok(())
        }
        _ => Err("不支持的文件操作".into()),
    }
}

// Iterative traversal, parent before children. Bound both ZIP metadata and
// rollback bookkeeping independently of file size.
pub(super) struct Tree {
    sftp: Arc<SftpSession>,
    cancel: CancellationToken,
    root: String,
    stack: Vec<String>,
    count: usize,
    path_bytes: usize,
}

impl Tree {
    pub(super) fn new(sftp: Arc<SftpSession>, cancel: CancellationToken, root: String) -> Self {
        Self { sftp, cancel, stack: vec![root.clone()], root, count: 1, path_bytes: 0 }
    }

    pub(super) async fn next(&mut self) -> Result<Option<(String, FileAttributes)>, String> {
        let Some(path) = self.stack.pop() else { return Ok(None) };
        let attrs = transfer_step(&self.cancel, self.sftp.symlink_metadata(&path)).await?;
        if attrs.is_dir() {
            let entries = transfer_step(&self.cancel, self.sftp.read_dir(&path)).await?;
            for entry in entries {
                let name = entry.file_name().into_string().map_err(err)?;
                if !valid_name(&name) {
                    return Err("远程目录中包含无效文件名。".into());
                }
                self.count += 1;
                self.path_bytes += path.len() + 1 + name.len();
                if self.count > 50_000 || self.path_bytes > 16 * 1024 * 1024 {
                    return Err("目录过大，请分批操作。".into());
                }
                self.stack.push(format!("{path}/{name}"));
            }
        } else if !attrs.is_regular() {
            return Err(format!("不支持处理符号链接或特殊文件：{path}"));
        }
        Ok(Some((path, attrs)))
    }
}

fn check_size(expected: Option<u64>, actual: u64) -> Result<(), String> {
    if expected.is_some_and(|size| size != actual) {
        return Err("源文件大小发生变化，请重试。".into());
    }
    Ok(())
}

async fn copy(mut tree: Tree, stage: &str, created: &mut Vec<(String, bool)>) -> Result<(), String> {
    while let Some((path, attrs)) = tree.next().await? {
        let dest = format!("{stage}{}", &path[tree.root.len()..]);
        if attrs.is_dir() {
            tree.sftp.create_dir(&dest).await.map_err(err)?;
            created.push((dest.clone(), true));
            // Do not expose contents from a private directory through a more
            // permissive server default. Only narrow group/other access.
            let bits = transfer_step(&tree.cancel, tree.sftp.symlink_metadata(&dest)).await?.permissions;
            let bits = bits.ok_or("无法确认新目录权限")? & 0o777;
            let allowed = bits & (attrs.permissions.unwrap_or(0o700) | 0o700);
            if allowed != bits {
                transfer_step(&tree.cancel, tree.sftp.set_metadata(&dest, permissions(allowed))).await?;
            }
        } else {
            let mut input = transfer_step(&tree.cancel, tree.sftp.open(path)).await?;
            let mut output = create(&tree.sftp, &dest, permissions(attrs.permissions.unwrap_or(0o600) & 0o777)).await?;
            created.push((dest, false));
            let copied = transfer_step(&tree.cancel, tokio::io::copy(&mut input, &mut output)).await?;
            transfer_step(&tree.cancel, input.close()).await?;
            transfer_step(&tree.cancel, output.close()).await?;
            check_size(attrs.size, copied)?;
        }
    }
    Ok(())
}

// zip is synchronous. Only use this adapter on a blocking worker, never on
// the runtime thread. Buffered writes go straight to the remote staging file.
struct ZipOutput<'a> {
    runtime: &'a Handle,
    cancel: &'a CancellationToken,
    file: &'a mut File,
}

impl Write for ZipOutput<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.runtime.block_on(transfer_step(self.cancel, self.file.write(bytes))).map_err(io::Error::other)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.runtime.block_on(transfer_step(self.cancel, self.file.flush())).map_err(io::Error::other)
    }
}

fn compress(mut tree: Tree, mut output: File) -> Result<(), String> {
    let runtime = Handle::current();
    let cancel = tree.cancel.clone();
    let writer = ZipOutput { runtime: &runtime, cancel: &cancel, file: &mut output };
    let mut zip = ZipWriter::new_stream(BufWriter::with_capacity(65536, writer));
    let offset = tree.root.rfind('/').unwrap() + 1;
    let mut buffer = vec![0; 65536];
    while let Some((path, attrs)) = runtime.block_on(tree.next())? {
        let name = &path[offset..];
        if name.contains(':') {
            return Err(format!("ZIP 中的文件名不能包含冒号：{name}"));
        }
        let options = SimpleFileOptions::default().unix_permissions(attrs.permissions.unwrap_or(0o600) & 0o777);
        if attrs.is_dir() {
            zip.add_directory(name, options).map_err(err)?;
        } else {
            let options =
                options.compression_method(CompressionMethod::Deflated).large_file(attrs.len() >= 0xffff_ffff);
            zip.start_file(name, options).map_err(err)?;
            let mut input = runtime.block_on(transfer_step(&cancel, tree.sftp.open(path)))?;
            let mut read = 0;
            loop {
                let count = runtime.block_on(transfer_step(&cancel, input.read(&mut buffer)))?;
                if count == 0 {
                    break;
                }
                read += count as u64;
                zip.write_all(&buffer[..count]).map_err(err)?;
            }
            runtime.block_on(transfer_step(&cancel, input.close()))?;
            check_size(attrs.size, read)?;
        }
    }
    zip.finish().map_err(err)?.into_inner().flush().map_err(err)?;
    runtime.block_on(transfer_step(&cancel, output.close()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mode_is_octal_and_setstat_does_not_change_metadata_or_size() {
        for bad in ["", "64", "888", "+644", "10000", " 644", "755\n"] {
            assert!(mode(bad).is_err());
        }
        for (input, expected) in [("000", 0), ("644", 0o644), ("0755", 0o755), ("1777", 0o1777)] {
            let attrs = permissions(mode(input).unwrap());
            assert_eq!(attrs.permissions, Some(expected));
            assert_eq!(attrs.size, None);
            assert_eq!(attrs.uid, None);
            assert_eq!(attrs.mtime, None);
        }
    }

    #[test]
    fn entry_validation_rejects_traversal_and_root_without_rewriting_real_names() {
        for path in ["", "/", ".", "/.", "file", "dir/file", "/a//b", "/a/../b", "/a/.", "/b/", "/a\\b", "/a\0b"] {
            assert!(split_entry(path).is_err(), "{path:?}");
        }
        assert_eq!(split_entry("/.hidden").unwrap(), ("", ".hidden"));
        assert_eq!(split_entry("/文档/ 报告.1 ").unwrap(), ("/文档", " 报告.1 "));
        assert!(!valid_name("../escape"));
    }

    #[test]
    fn a_destination_must_be_outside_the_source_tree() {
        assert!(outside_source("/logs", "/logs").is_err());
        assert!(outside_source("/logs", "/logs/archive/a").is_err());
        assert!(outside_source("/logs", "/logs-1").is_ok());
        assert!(outside_source("/logs", "/logs.zip").is_ok());
    }

    #[test]
    fn copies_can_handle_missing_size_but_not_truncated_or_growing_files() {
        assert!(check_size(None, 10).is_ok());
        assert!(check_size(Some(0), 0).is_ok());
        assert!(check_size(Some(100), 90).is_err());
        assert!(check_size(Some(100), 101).is_err());
    }
}
