//! The compiler for browsers, without a binding generator: strings go through the module's memory
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}
/// Takes the text at `at`, and returns where the result is: its length in 4 bytes, then its text
/// # Safety
/// `at` and `len` must be those of an `alloc`
#[no_mangle]
pub unsafe extern "C" fn compile(at: *mut u8, len: usize) -> *const u8 {
    let text = String::from_utf8_unchecked(Vec::from_raw_parts(at, len, len));
    let result = jstt::compile(&text, "Schema", "", false, jstt::Opts::default()).unwrap_or_else(|it| it);
    let mut out = (result.len() as u32).to_le_bytes().to_vec();
    out.extend(result.as_bytes());
    Box::leak(out.into_boxed_slice()).as_ptr()
}
