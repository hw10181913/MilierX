// Terminal sessions use ConPTY; the desktop host does not need its own console.
#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

fn main() {
    if dbx_lib::run_backup_worker_if_requested() {
        return;
    }
    #[cfg(target_os = "linux")]
    gtk::glib::set_prgname(Some("MilierX"));
    dbx_lib::run();
}
