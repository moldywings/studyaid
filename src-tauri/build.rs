fn main() {
    // Sync's Google sign-in client is built in from these (docs/SYNC.md).
    println!("cargo:rerun-if-env-changed=STUDYAID_GOOGLE_CLIENT_ID");
    println!("cargo:rerun-if-env-changed=STUDYAID_GOOGLE_CLIENT_SECRET");
    tauri_build::build()
}
