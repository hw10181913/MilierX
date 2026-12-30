//! Pass MSTSC a current-user DPAPI blob, never plaintext arguments or a global TERMSRV entry.
use std::{
    ffi::OsString,
    fmt::Write as _,
    fs::File,
    io::{self, Write as _},
    mem::{size_of, size_of_val},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::Mutex,
    time::Duration,
};
use tempfile::TempPath;
use windows_sys::Win32::{
    Foundation::{LocalFree, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE},
    Security::{
        AddAccessAllowedAce,
        Cryptography::{CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB},
        GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor, SetSecurityDescriptorControl,
        SetSecurityDescriptorDacl, TokenUser, ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, SECURITY_ATTRIBUTES,
        SECURITY_DESCRIPTOR, SECURITY_MAX_SID_SIZE, SE_DACL_PROTECTED, TOKEN_QUERY, TOKEN_USER,
    },
    Storage::FileSystem::{
        CreateFileW, GetVolumeInformationByHandleW, CREATE_NEW, FILE_ALL_ACCESS, FILE_ATTRIBUTE_TEMPORARY,
    },
    System::{
        SystemInformation::GetSystemDirectoryW,
        SystemServices::{FILE_PERSISTENT_ACLS, SECURITY_DESCRIPTOR_REVISION},
        Threading::{GetCurrentProcess, OpenProcessToken},
    },
};

static ACTIVE_FILES: Mutex<Option<Vec<TempPath>>> = Mutex::new(Some(Vec::new()));

pub(crate) fn cleanup_rdp_files() {
    // Prevent launching a new client after exit cleanup has started.
    ACTIVE_FILES.lock().unwrap_or_else(|e| e.into_inner()).take();
}

fn mstsc(settings_file: &Path) -> Result<tokio::process::Command, String> {
    let mut path = [0_u16; 32768];
    // SAFETY: the length is in WCHARs and includes room for the terminating NUL.
    let len = unsafe { GetSystemDirectoryW(path.as_mut_ptr(), path.len() as u32) } as usize;
    if len == 0 || len >= path.len() {
        return Err("找不到 Windows 系统目录。".into());
    }
    let executable = PathBuf::from(OsString::from_wide(&path[..len])).join("mstsc.exe");
    let mut command = tokio::process::Command::new(executable);
    command.arg(settings_file);
    Ok(command)
}

fn protect_password(password: String) -> Result<String, String> {
    // The RDP password 51 field is hex-encoded DPAPI over UTF-16LE without a trailing NUL.
    let mut utf16: Vec<u16> = password.encode_utf16().collect();
    for byte in password.into_bytes().iter_mut() {
        // SAFETY: each byte is part of the owned, now byte-oriented allocation.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    let input = CRYPT_INTEGER_BLOB { cbData: (utf16.len() * 2) as u32, pbData: utf16.as_mut_ptr().cast() };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: input remains valid for this synchronous call; DPAPI owns the result until LocalFree.
    let ok =
        unsafe { CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output) };
    for unit in &mut utf16 {
        unsafe { std::ptr::write_volatile(unit, 0) };
    }
    if ok == 0 || output.pbData.is_null() {
        return Err("Windows 无法加密远程桌面密码，请检查当前用户的 DPAPI 服务。".into());
    }
    let mut hex = String::with_capacity(output.cbData as usize * 2);
    // SAFETY: a successful call returns cbData initialized bytes allocated with LocalAlloc.
    unsafe {
        for byte in std::slice::from_raw_parts(output.pbData, output.cbData as usize) {
            write!(hex, "{byte:02X}").unwrap();
        }
        LocalFree(output.pbData.cast());
    }
    Ok(hex)
}

fn settings(address: &str, port: u16, username: &str, password: String) -> Result<Vec<u8>, String> {
    if username.len() > 1024 || username.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')) {
        return Err("远程桌面用户名过长或包含无效字符。".into());
    }
    if !password.is_empty() && username.is_empty() {
        return Err("使用密码登录远程桌面时请填写用户名。".into());
    }
    if password.len() > 4096 || password.contains('\0') {
        return Err("远程桌面密码过长或包含无效字符。".into());
    }
    let mut text =
        format!("\u{feff}full address:s:{address}:{port}\r\nauthentication level:i:2\r\nenablecredsspsupport:i:1\r\n");
    if !username.is_empty() {
        write!(text, "username:s:{username}\r\n").unwrap();
    }
    if password.is_empty() {
        text.push_str("prompt for credentials:i:1\r\n");
    } else {
        let protected = protect_password(password)?;
        write!(text, "prompt for credentials:i:0\r\npassword 51:b:{protected}\r\n").unwrap();
    }
    Ok(text.encode_utf16().flat_map(u16::to_le_bytes).collect())
}

fn private_file(path: &Path) -> io::Result<File> {
    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // TokenUser includes an inline, variable-length SID. Use aligned storage for both Win32 APIs.
    const USER_BYTES: usize = size_of::<TOKEN_USER>() + SECURITY_MAX_SID_SIZE as usize;
    const ACL_BYTES: usize = size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() + SECURITY_MAX_SID_SIZE as usize;
    let mut user = [0_usize; USER_BYTES.div_ceil(size_of::<usize>())];
    let mut acl = [0_u32; ACL_BYTES.div_ceil(4)];
    let mut descriptor = SECURITY_DESCRIPTOR::default();
    let sd = std::ptr::addr_of_mut!(descriptor).cast();
    // SAFETY: all buffers have the required size and alignment and outlive CreateFileW.
    // Set the protected DACL atomically at creation, before any secret is written.
    unsafe {
        let mut token = null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(token);
        let mut used = 0;
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            user.as_mut_ptr().cast(),
            size_of_val(&user) as u32,
            &mut used,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let access = acl.as_mut_ptr().cast();
        if InitializeAcl(access, size_of_val(&acl) as u32, ACL_REVISION) == 0
            || AddAccessAllowedAce(access, ACL_REVISION, FILE_ALL_ACCESS, sid) == 0
            || InitializeSecurityDescriptor(sd, SECURITY_DESCRIPTOR_REVISION) == 0
            || SetSecurityDescriptorDacl(sd, 1, access, 0) == 0
            || SetSecurityDescriptorControl(sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let handle = CreateFileW(
            path.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_TEMPORARY,
            null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(File::from_raw_handle(handle))
    }
}

fn temporary_settings(bytes: &[u8]) -> Result<TempPath, String> {
    let mut file = tempfile::Builder::new()
        .prefix("milierx-")
        .rand_bytes(16)
        .suffix(".rdp")
        .make(private_file)
        .map_err(|e| format!("无法创建仅当前用户可访问的远程桌面文件：{e}"))?;
    let mut flags = 0;
    // SAFETY: the file handle is live, and only the filesystem flags are requested.
    let ok = unsafe {
        GetVolumeInformationByHandleW(
            file.as_file().as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            null_mut(),
            0,
        )
    };
    if ok == 0 || flags & FILE_PERSISTENT_ACLS == 0 {
        return Err("远程桌面临时文件需要支持访问权限的 Windows 文件系统。".into());
    }
    file.write_all(bytes).map_err(|e| format!("无法写入远程桌面连接配置：{e}"))?;
    Ok(file.into_temp_path())
}

pub(super) fn launch(address: &str, port: u16, username: &str, password: String) -> Result<(), String> {
    let bytes = settings(address, port, username, password)?;
    let mut active = ACTIVE_FILES.lock().map_err(|_| "远程桌面临时文件管理器不可用。")?;
    let files = active.as_mut().ok_or("应用正在退出。")?;
    let file = temporary_settings(&bytes)?;
    let path = file.to_path_buf();
    let mut client = mstsc(&path)?.spawn().map_err(|e| format!("无法启动 Windows 远程桌面 (mstsc.exe)：{e}"))?;
    files.push(file);
    // MSTSC consumes the file on startup. Bound its lifetime even for long-lived sessions.
    tauri::async_runtime::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_secs(60), client.wait()).await;
        if let Some(files) = ACTIVE_FILES.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            files.retain(|file| **file != path);
        }
    });
    Ok(())
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
