use super::*;
use windows_sys::Win32::Security::{
    Cryptography::CryptUnprotectData, GetFileSecurityW, GetSecurityDescriptorControl, GetSecurityDescriptorDacl,
    DACL_SECURITY_INFORMATION,
};

fn decode(bytes: &[u8]) -> String {
    assert!(bytes.starts_with(&[0xff, 0xfe]));
    String::from_utf16(&bytes[2..].chunks_exact(2).map(|p| u16::from_le_bytes([p[0], p[1]])).collect::<Vec<_>>())
        .unwrap()
}

#[test]
fn rdp_uses_interactive_login_if_no_password_was_supplied() {
    let config = decode(&settings("[::1]", 3398, "", String::new()).unwrap());
    assert!(config.contains("full address:s:[::1]:3398\r\n"));
    assert!(config.contains("prompt for credentials:i:1\r\n"));
    assert!(config.contains("authentication level:i:2\r\n"));
    assert!(config.contains("enablecredsspsupport:i:1\r\n"));
    assert!(!config.contains("password 51:"));
    assert!(!config.contains("username:s:"));
}

#[test]
fn rejects_extra_settings_and_ambiguous_logins() {
    for username in ["bad\nfull address:s:test", "bad\r", "bad\u{2028}line", "bad\0name", ""] {
        assert!(settings("host.test", 3389, username, "synthetic".into()).is_err());
    }
    assert!(settings("host.test", 3389, "demo", "invalid\0".into()).is_err());
}

#[test]
fn password_field_roundtrips_only_the_synthetic_utf16_password_with_dpapi() {
    const SAMPLE: &str = " test 密码 123 ";
    let content = settings("host.test", 3389, r"LAB\user", SAMPLE.into()).unwrap();
    let config = decode(&content);
    assert!(config.contains("username:s:LAB\\user\r\n"));
    assert!(config.contains("prompt for credentials:i:0\r\n"));
    assert!(!config.contains(SAMPLE));
    let hex = config.lines().find_map(|line| line.strip_prefix("password 51:b:")).unwrap();
    assert_eq!(hex.len() % 2, 0);
    let mut bytes: Vec<u8> =
        (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect();
    let input = CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_mut_ptr() };
    let mut plain = CRYPT_INTEGER_BLOB::default();
    // Read only the synthetic bytes produced by this test.
    let actual = unsafe {
        assert_ne!(
            CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut plain),
            0
        );
        let value = std::slice::from_raw_parts(plain.pbData, plain.cbData as usize).to_vec();
        LocalFree(plain.pbData.cast());
        value
    };
    assert_eq!(actual, SAMPLE.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>());
}

#[test]
fn temporary_rdp_uses_a_protected_single_user_acl_and_only_its_path_goes_to_mstsc() {
    let content = settings("host.test", 3389, "demo", "synthetic".into()).unwrap();
    let file = temporary_settings(&content).unwrap();
    let path = file.to_path_buf();
    assert_eq!(path.extension().unwrap(), "rdp");
    assert_eq!(std::fs::read(&path).unwrap(), content);
    let command = mstsc(&path).unwrap();
    assert!(Path::new(command.as_std().get_program()).ends_with("mstsc.exe"));
    assert_eq!(command.as_std().get_args().collect::<Vec<_>>(), vec![path.as_os_str()]);

    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut buffer = [0_usize; 128];
    let descriptor = buffer.as_mut_ptr().cast();
    let (mut size, mut control, mut revision) = (0, 0, 0);
    let (mut present, mut acl, mut defaulted) = (0, null_mut(), 0);
    // All pointers into the descriptor are used only while its aligned buffer is live.
    unsafe {
        assert_ne!(
            GetFileSecurityW(
                name.as_ptr(),
                DACL_SECURITY_INFORMATION,
                descriptor,
                size_of_val(&buffer) as u32,
                &mut size
            ),
            0
        );
        assert_ne!(GetSecurityDescriptorControl(descriptor, &mut control, &mut revision), 0);
        assert_ne!(control & SE_DACL_PROTECTED, 0);
        assert_ne!(GetSecurityDescriptorDacl(descriptor, &mut present, &mut acl, &mut defaulted), 0);
        assert_ne!(present, 0);
        assert!(!acl.is_null());
        assert_eq!((*acl).AceCount, 1);
    }
    drop(file);
    assert!(!path.exists());
}

#[test]
fn application_shutdown_removes_pending_rdp_files() {
    let file = temporary_settings(b"test").unwrap();
    let path = file.to_path_buf();
    ACTIVE_FILES.lock().unwrap().as_mut().unwrap().push(file);
    cleanup_rdp_files();
    assert!(!path.exists());
    *ACTIVE_FILES.lock().unwrap() = Some(Vec::new());
}
