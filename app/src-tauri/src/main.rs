#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
fn attach_parent_console_if_needed() {
    // `opencli-app.exe` uses the Windows GUI subsystem so normal desktop
    // launches don't flash a console window. When invoked by `opencli.cmd`
    // in `--__opencli_shim` mode from an interactive terminal (without piped
    // stdout/stderr), re-attach to the parent console so stdout/stderr reach
    // the user's terminal instead of being silently dropped.
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    const STD_OUTPUT_HANDLE: u32 = (-11i32) as u32;
    const STD_ERROR_HANDLE: u32 = (-12i32) as u32;
    const FILE_TYPE_UNKNOWN: u32 = 0;

    #[link(name = "kernel32")]
    extern "system" {
        fn AttachConsole(dw_process_id: u32) -> i32;
        fn GetStdHandle(n_std_handle: u32) -> *mut core::ffi::c_void;
        fn GetFileType(h_file: *mut core::ffi::c_void) -> u32;
    }

    unsafe {
        let out_handle = GetStdHandle(STD_OUTPUT_HANDLE);
        let err_handle = GetStdHandle(STD_ERROR_HANDLE);
        let has_out = !out_handle.is_null() && GetFileType(out_handle) != FILE_TYPE_UNKNOWN;
        let has_err = !err_handle.is_null() && GetFileType(err_handle) != FILE_TYPE_UNKNOWN;
        if !has_out && !has_err {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

fn main() {
    let mut args = std::env::args();
    let _binary = args.next();
    if args.next().as_deref() == Some("__opencli_shim") {
        #[cfg(windows)]
        attach_parent_console_if_needed();
        std::process::exit(opencli_app_lib::run_cli_shim(args.collect()));
    }

    opencli_app_lib::run();
}
