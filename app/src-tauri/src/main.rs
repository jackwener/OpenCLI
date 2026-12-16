#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
fn attach_parent_console_if_needed() {
    // `opencli-app.exe` uses the Windows GUI subsystem so normal desktop
    // launches don't flash a console window. When invoked by `opencli.cmd`
    // in `__opencli_shim` mode from an interactive terminal — even when only
    // stdout OR stderr is redirected (`opencli ... > out.json` or `2> err.log`) —
    // re-attach to the parent console while preserving any already-redirected
    // standard handles so neither stdout nor stderr is silently dropped.
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    const STD_INPUT_HANDLE: u32 = (-10i32) as u32;
    const STD_OUTPUT_HANDLE: u32 = (-11i32) as u32;
    const STD_ERROR_HANDLE: u32 = (-12i32) as u32;
    const FILE_TYPE_UNKNOWN: u32 = 0;

    #[link(name = "kernel32")]
    extern "system" {
        fn AttachConsole(dw_process_id: u32) -> i32;
        fn GetStdHandle(n_std_handle: u32) -> *mut core::ffi::c_void;
        fn SetStdHandle(n_std_handle: u32, h_handle: *mut core::ffi::c_void) -> i32;
        fn GetFileType(h_file: *mut core::ffi::c_void) -> u32;
    }

    unsafe {
        let in_handle = GetStdHandle(STD_INPUT_HANDLE);
        let out_handle = GetStdHandle(STD_OUTPUT_HANDLE);
        let err_handle = GetStdHandle(STD_ERROR_HANDLE);
        let is_valid = |h: *mut core::ffi::c_void| {
            !h.is_null() && h != (usize::MAX as *mut core::ffi::c_void) && GetFileType(h) != FILE_TYPE_UNKNOWN
        };
        let has_in = is_valid(in_handle);
        let has_out = is_valid(out_handle);
        let has_err = is_valid(err_handle);
        if !has_out || !has_err {
            if AttachConsole(ATTACH_PARENT_PROCESS) != 0 {
                // Restore any handles that were already redirected by the caller.
                if has_in {
                    let _ = SetStdHandle(STD_INPUT_HANDLE, in_handle);
                }
                if has_out {
                    let _ = SetStdHandle(STD_OUTPUT_HANDLE, out_handle);
                }
                if has_err {
                    let _ = SetStdHandle(STD_ERROR_HANDLE, err_handle);
                }
            }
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
