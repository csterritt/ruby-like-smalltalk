use std::io::{BufRead, BufReader, ErrorKind, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub mod ruby;
pub mod state_store;

use ruby::{RubyEvent, Session, SessionConfig, Stream};
use state_store::{SaveReport, StateHistory, StateStore, StateUpdate, StoredState};

use tauri::{
    Emitter, Manager, PhysicalSize,
    menu::{MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
};

#[derive(Default)]
struct HistoryMenuState {
    item: Mutex<Option<MenuItem<tauri::Wry>>>,
}

fn set_history_menu_enabled(history_menu: &HistoryMenuState, enabled: bool) {
    let item = history_menu
        .item
        .lock()
        .ok()
        .and_then(|item| item.clone());
    if let Some(item) = item {
        let _ = item.set_enabled(enabled);
    }
}

#[tauri::command]
fn load_rls_state(store: tauri::State<StateStore>) -> StoredState {
    store.load()
}

#[tauri::command(async)]
fn save_rls_state(
    store: tauri::State<StateStore>,
    history_menu: tauri::State<HistoryMenuState>,
    state: StateUpdate,
) -> Result<SaveReport, String> {
    let result = store.save(state);
    if result.is_ok() {
        set_history_menu_enabled(&history_menu, store.has_history());
    }
    result
}

#[tauri::command(async)]
fn load_rls_history(store: tauri::State<StateStore>) -> StateHistory {
    store.history()
}

#[tauri::command(async)]
fn rls_history_available(
    store: tauri::State<StateStore>,
    history_menu: tauri::State<HistoryMenuState>,
) -> bool {
    let available = store.has_history();
    set_history_menu_enabled(&history_menu, available);
    available
}

#[tauri::command]
fn current_dir() -> Result<String, String> {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
    is_link: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    link_target: Option<String>,
    permissions: String,
    size: u64,
    owner: String,
    mtime_ms: i64,
}

fn dir_entry(name: String, path: &std::path::Path) -> DirEntry {
    // Metadata for display describes the link itself, like `ls -l`.
    let md = std::fs::symlink_metadata(path).ok();
    let is_link = md.as_ref().is_some_and(|m| m.file_type().is_symlink());
    let link_target = if is_link {
        std::fs::read_link(path)
            .ok()
            .map(|t| t.to_string_lossy().into_owned())
    } else {
        None
    };
    DirEntry {
        name,
        path: path.to_string_lossy().into_owned(),
        // `is_dir` follows links so navigation treats symlinked dirs as dirs.
        is_dir: path.is_dir(),
        is_link,
        link_target,
        permissions: md.as_ref().map(permissions_string).unwrap_or_default(),
        size: md.as_ref().map(|m| m.len()).unwrap_or(0),
        owner: md.as_ref().map(owner_name).unwrap_or_default(),
        mtime_ms: md.as_ref().map(mtime_ms).unwrap_or(0),
    }
}

// `mode_t` differs across unixes (u32 on Linux, u16 on macOS) while
// MetadataExt::mode() always returns u32, so normalize the libc constants.
#[cfg(unix)]
fn format_mode(mode: u32) -> String {
    const S_IFMT: u32 = libc::S_IFMT as u32;
    const S_IFDIR: u32 = libc::S_IFDIR as u32;
    const S_IFLNK: u32 = libc::S_IFLNK as u32;
    const S_IFSOCK: u32 = libc::S_IFSOCK as u32;
    const S_IFIFO: u32 = libc::S_IFIFO as u32;
    const S_IFBLK: u32 = libc::S_IFBLK as u32;
    const S_IFCHR: u32 = libc::S_IFCHR as u32;
    const S_IRUSR: u32 = libc::S_IRUSR as u32;
    const S_IWUSR: u32 = libc::S_IWUSR as u32;
    const S_IXUSR: u32 = libc::S_IXUSR as u32;
    const S_IRGRP: u32 = libc::S_IRGRP as u32;
    const S_IWGRP: u32 = libc::S_IWGRP as u32;
    const S_IXGRP: u32 = libc::S_IXGRP as u32;
    const S_IROTH: u32 = libc::S_IROTH as u32;
    const S_IWOTH: u32 = libc::S_IWOTH as u32;
    const S_IXOTH: u32 = libc::S_IXOTH as u32;
    const S_ISUID: u32 = libc::S_ISUID as u32;
    const S_ISGID: u32 = libc::S_ISGID as u32;
    const S_ISVTX: u32 = libc::S_ISVTX as u32;

    let mut s = String::with_capacity(10);
    s.push(match mode & S_IFMT {
        S_IFDIR => 'd',
        S_IFLNK => 'l',
        S_IFSOCK => 's',
        S_IFIFO => 'p',
        S_IFBLK => 'b',
        S_IFCHR => 'c',
        _ => '-',
    });
    for (r, w, x) in [
        (S_IRUSR, S_IWUSR, S_IXUSR),
        (S_IRGRP, S_IWGRP, S_IXGRP),
        (S_IROTH, S_IWOTH, S_IXOTH),
    ] {
        s.push(if mode & r != 0 { 'r' } else { '-' });
        s.push(if mode & w != 0 { 'w' } else { '-' });
        s.push(if mode & x != 0 { 'x' } else { '-' });
    }
    if mode & S_ISUID != 0 {
        s.replace_range(3..4, if mode & S_IXUSR != 0 { "s" } else { "S" });
    }
    if mode & S_ISGID != 0 {
        s.replace_range(6..7, if mode & S_IXGRP != 0 { "s" } else { "S" });
    }
    if mode & S_ISVTX != 0 {
        s.replace_range(9..10, if mode & S_IXOTH != 0 { "t" } else { "T" });
    }
    s
}

#[cfg(unix)]
fn permissions_string(md: &std::fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    format_mode(md.mode())
}

#[cfg(not(unix))]
fn permissions_string(_md: &std::fs::Metadata) -> String {
    String::new()
}

#[cfg(unix)]
fn owner_name(md: &std::fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let uid = md.uid();
    unsafe {
        let mut pwd: libc::passwd = std::mem::zeroed();
        let mut buf = [0 as libc::c_char; 1024];
        let mut result = std::ptr::null_mut();
        if libc::getpwuid_r(uid, &mut pwd, buf.as_mut_ptr(), buf.len(), &mut result) == 0
            && !result.is_null()
            && !pwd.pw_name.is_null()
        {
            return std::ffi::CStr::from_ptr(pwd.pw_name)
                .to_string_lossy()
                .into_owned();
        }
    }
    uid.to_string()
}

#[cfg(not(unix))]
fn owner_name(_md: &std::fs::Metadata) -> String {
    String::new()
}

#[cfg(unix)]
fn mtime_ms(md: &std::fs::Metadata) -> i64 {
    use std::os::unix::fs::MetadataExt;
    md.mtime().saturating_mul(1000)
}

#[cfg(not(unix))]
fn mtime_ms(md: &std::fs::Metadata) -> i64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

fn dir_items(path: &std::path::Path) -> Result<Vec<DirEntry>, String> {
    let entries = std::fs::read_dir(path).map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with('.') {
            items.push(dir_entry(name, &entry.path()));
        }
    }
    if let Some(parent) = path.parent() {
        items.insert(0, dir_entry("..".to_string(), parent));
    }
    Ok(items)
}

#[tauri::command]
fn list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    dir_items(std::path::Path::new(&path))
}

// The tree shows at most four levels (indent depths 0..3) and at most
// 200 entries per directory. Named dirs are listed but never descended.
const TREE_MAX_DEPTH: usize = 4;
const TREE_MAX_CHILDREN: usize = 200;
const TREE_SKIP_DIRS: [&str; 3] = [".git", ".jj", "node_modules"];

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TreeEntry {
    #[serde(flatten)]
    entry: DirEntry,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<TreeEntry>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hidden_children: Option<usize>,
}

fn dir_item_count(path: &std::path::Path) -> usize {
    std::fs::read_dir(path)
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
                .count()
        })
        .unwrap_or(0)
}

fn tree_entry(name: String, path: &std::path::Path, depth: usize) -> TreeEntry {
    let entry = dir_entry(name, path);
    // Symlinked dirs are not followed: they'd risk recursion loops.
    let (children, hidden_children) = if entry.is_dir && !entry.is_link {
        if depth + 1 >= TREE_MAX_DEPTH || TREE_SKIP_DIRS.contains(&entry.name.as_str()) {
            (None, Some(dir_item_count(path)))
        } else {
            match tree_children(path, depth + 1) {
                Some((items, hidden)) => (Some(items), hidden),
                None => (None, None),
            }
        }
    } else {
        (None, None)
    };
    TreeEntry {
        entry,
        children,
        hidden_children,
    }
}

fn tree_children(
    path: &std::path::Path,
    depth: usize,
) -> Option<(Vec<TreeEntry>, Option<usize>)> {
    let entries = std::fs::read_dir(path).ok()?;
    // Sort before truncating so the kept 200 are the first 200 by name.
    let mut names: Vec<(String, std::path::PathBuf)> = entries
        .flatten()
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .filter(|(name, _)| !name.starts_with('.'))
        .collect();
    names.sort_by(|a, b| a.0.cmp(&b.0));
    let total = names.len();
    let items = names
        .into_iter()
        .take(TREE_MAX_CHILDREN)
        .map(|(name, path)| tree_entry(name, &path, depth))
        .collect();
    Some((items, (total > TREE_MAX_CHILDREN).then(|| total - TREE_MAX_CHILDREN)))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TreeRoot {
    items: Vec<TreeEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hidden_children: Option<usize>,
}

#[tauri::command(async)]
fn list_dir_tree(path: String) -> Result<TreeRoot, String> {
    let root = std::path::Path::new(&path);
    let mut items = Vec::new();
    if let Some(parent) = root.parent() {
        items.push(TreeEntry {
            entry: dir_entry("..".to_string(), parent),
            children: None,
            hidden_children: None,
        });
    }
    let (mut children, hidden_children) =
        tree_children(root, 0).ok_or_else(|| format!("cannot read {path}"))?;
    items.append(&mut children);
    Ok(TreeRoot {
        items,
        hidden_children,
    })
}

const LINE_INDEX_INTERVAL: usize = 128;

#[derive(Default)]
struct ScanState {
    offsets: Vec<u64>,
    scanned_lines: usize,
    final_line_count: Option<usize>,
    error: Option<String>,
}

struct IndexedFile {
    path: std::path::PathBuf,
    reader: Mutex<BufReader<std::fs::File>>,
    scan: Arc<Mutex<ScanState>>,
    cancel: Arc<AtomicBool>,
}

#[derive(Default)]
struct PagerState {
    current: Option<(u64, Arc<IndexedFile>)>,
    next_id: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedFile {
    file_id: u64,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TextFileStatus {
    scanned_lines: usize,
    final_line_count: Option<usize>,
    error: Option<String>,
}

fn read_error(error: std::io::Error) -> String {
    if error.kind() == ErrorKind::InvalidData {
        "Can't open a binary file".to_string()
    } else {
        error.to_string()
    }
}

fn trim_line_end(mut line: String) -> String {
    if line.ends_with('\n') {
        line.pop();
        if line.ends_with('\r') {
            line.pop();
        }
    }
    line
}

fn scan_reader<R: BufRead>(
    reader: &mut R,
    scan: &Arc<Mutex<ScanState>>,
    cancel: &AtomicBool,
) -> Result<bool, String> {
    let mut byte_offset = 0_u64;
    let mut line_count = 0_usize;
    let mut line = String::new();

    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let line_offset = byte_offset;
        line.clear();
        let bytes = reader.read_line(&mut line).map_err(read_error)?;
        if bytes == 0 {
            break;
        }
        if line.as_bytes().contains(&0) {
            return Err("Can't open a binary file".to_string());
        }

        {
            let mut state = scan
                .lock()
                .map_err(|_| "File scan state unavailable".to_string())?;
            if line_count % LINE_INDEX_INTERVAL == 0 {
                state.offsets.push(line_offset);
            }
            line_count += 1;
            state.scanned_lines = line_count;
        }
        byte_offset += bytes as u64;
    }

    if cancel.load(Ordering::Relaxed) {
        return Ok(false);
    }
    let mut state = scan
        .lock()
        .map_err(|_| "File scan state unavailable".to_string())?;
    state.final_line_count = Some(line_count);
    Ok(true)
}

#[cfg(test)]
fn index_lines<R: BufRead>(reader: &mut R) -> Result<(Vec<u64>, usize), String> {
    let scan = Arc::new(Mutex::new(ScanState::default()));
    let cancel = AtomicBool::new(false);
    scan_reader(reader, &scan, &cancel)?;
    let state = scan
        .lock()
        .map_err(|_| "File scan state unavailable".to_string())?;
    Ok((
        state.offsets.clone(),
        state.final_line_count.unwrap_or(state.scanned_lines),
    ))
}

fn read_indexed_lines<R: BufRead + Seek>(
    reader: &mut R,
    offsets: &[u64],
    line_count: usize,
    indices: &[usize],
) -> Result<Vec<String>, String> {
    if indices.iter().any(|&index| index >= line_count) {
        return Err("Line index out of range".to_string());
    }

    let mut order: Vec<usize> = (0..indices.len()).collect();
    order.sort_by_key(|&position| indices[position]);
    let mut lines = vec![String::new(); indices.len()];
    let mut line = String::new();
    let mut order_pos = 0_usize;

    while order_pos < order.len() {
        let target = indices[order[order_pos]];
        let checkpoint = target / LINE_INDEX_INTERVAL;
        let mut current_line = checkpoint * LINE_INDEX_INTERVAL;
        reader
            .seek(SeekFrom::Start(offsets[checkpoint]))
            .map_err(|e| e.to_string())?;

        while current_line < target {
            line.clear();
            let bytes = reader.read_line(&mut line).map_err(read_error)?;
            if bytes == 0 {
                return Err("File changed while reading".to_string());
            }
            current_line += 1;
        }

        loop {
            line.clear();
            let bytes = reader.read_line(&mut line).map_err(read_error)?;
            if bytes == 0 {
                return Err("File changed while reading".to_string());
            }
            lines[order[order_pos]] = trim_line_end(std::mem::take(&mut line));
            current_line += 1;
            order_pos += 1;

            if order_pos >= order.len() || indices[order[order_pos]] != current_line {
                break;
            }
        }
    }

    Ok(lines)
}

fn current_indexed(
    state: &Mutex<PagerState>,
    file_id: u64,
) -> Result<Arc<IndexedFile>, String> {
    let pager = state
        .lock()
        .map_err(|_| "File pager state unavailable".to_string())?;
    let Some((current_id, indexed)) = pager.current.as_ref() else {
        return Err("No file is open".to_string());
    };
    if *current_id != file_id {
        return Err("File is no longer open".to_string());
    }
    Ok(Arc::clone(indexed))
}

fn read_open_lines(indexed: &IndexedFile, indices: &[usize]) -> Result<Vec<String>, String> {
    if indices.is_empty() {
        return Ok(Vec::new());
    }

    let (offsets, line_count) = {
        let scan = indexed
            .scan
            .lock()
            .map_err(|_| "File scan state unavailable".to_string())?;
        if let Some(error) = &scan.error {
            return Err(error.clone());
        }
        let line_count = scan.final_line_count.unwrap_or(scan.scanned_lines);
        if indices.iter().any(|&index| index >= line_count) {
            if scan.final_line_count.is_some() {
                return Err("Line index out of range".to_string());
            }
            return Err("Line is not indexed yet".to_string());
        }
        let max_checkpoint = indices.iter().max().copied().unwrap_or(0) / LINE_INDEX_INTERVAL;
        if scan.offsets.len() <= max_checkpoint {
            return Err("Line is not indexed yet".to_string());
        }
        (scan.offsets[..=max_checkpoint].to_vec(), line_count)
    };

    let mut reader = indexed
        .reader
        .lock()
        .map_err(|_| "File reader unavailable".to_string())?;
    read_indexed_lines(&mut *reader, &offsets, line_count, indices)
}

#[tauri::command(async)]
fn open_text_file(
    path: String,
    state: tauri::State<'_, Mutex<PagerState>>,
) -> Result<OpenedFile, String> {
    let metadata = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    if metadata.is_dir() {
        return Err("Can't open a directory".to_string());
    }
    let scan_file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let read_file = std::fs::File::open(&path).map_err(|e| e.to_string())?;

    let scan = Arc::new(Mutex::new(ScanState::default()));
    let cancel = Arc::new(AtomicBool::new(false));
    let indexed = Arc::new(IndexedFile {
        path: std::path::PathBuf::from(&path),
        reader: Mutex::new(BufReader::new(read_file)),
        scan: Arc::clone(&scan),
        cancel: Arc::clone(&cancel),
    });

    let mut pager = state
        .lock()
        .map_err(|_| "File pager state unavailable".to_string())?;
    if let Some((_, previous)) = pager.current.take() {
        previous.cancel.store(true, Ordering::Relaxed);
    }
    pager.next_id += 1;
    let file_id = pager.next_id;
    pager.current = Some((file_id, indexed));
    drop(pager);

    let thread_scan = Arc::clone(&scan);
    let thread_cancel = Arc::clone(&cancel);
    std::thread::spawn(move || {
        let mut scanning_reader = BufReader::new(scan_file);
        if let Err(error) = scan_reader(&mut scanning_reader, &thread_scan, &thread_cancel) {
            if !thread_cancel.load(Ordering::Relaxed) {
                if let Ok(mut state) = thread_scan.lock() {
                    state.error = Some(error);
                }
            }
        }
    });

    Ok(OpenedFile { file_id })
}

#[tauri::command(async)]
fn text_file_status(
    file_id: u64,
    state: tauri::State<'_, Mutex<PagerState>>,
) -> Result<TextFileStatus, String> {
    let indexed = current_indexed(state.inner(), file_id)?;
    let scan = indexed
        .scan
        .lock()
        .map_err(|_| "File scan state unavailable".to_string())?;
    Ok(TextFileStatus {
        scanned_lines: scan.scanned_lines,
        final_line_count: scan.final_line_count,
        error: scan.error.clone(),
    })
}

#[tauri::command(async)]
fn read_text_lines(
    file_id: u64,
    indices: Vec<usize>,
    state: tauri::State<'_, Mutex<PagerState>>,
) -> Result<Vec<String>, String> {
    let indexed = current_indexed(state.inner(), file_id)?;
    read_open_lines(&indexed, &indices)
}

#[tauri::command(async)]
fn close_text_file(file_id: u64, state: tauri::State<'_, Mutex<PagerState>>) -> Result<(), String> {
    let mut pager = state
        .lock()
        .map_err(|_| "File pager state unavailable".to_string())?;
    if pager
        .current
        .as_ref()
        .is_some_and(|(current_id, _)| *current_id == file_id)
    {
        if let Some((_, indexed)) = pager.current.take() {
            indexed.cancel.store(true, Ordering::Relaxed);
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchMatch {
    line: usize,
    col: usize, // start column in UTF-16 code units (JS string index)
    len: usize, // match length in UTF-16 code units
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

// (byte offset, byte len) of every match in `text`, one candidate per
// distinct start position; zero-length matches are skipped.
fn find_matches(re: &regex::Regex, text: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(m) = re.find_at(text, pos) {
        if m.is_empty() {
            match text[m.start()..].chars().next() {
                Some(c) => pos = m.start() + c.len_utf8(),
                None => break,
            }
            continue;
        }
        out.push((m.start(), m.len()));
        match text[m.start()..].chars().next() {
            Some(c) => pos = m.start() + c.len_utf8(),
            None => break,
        }
    }
    out
}

fn search_match(line: usize, text: &str, byte: usize, byte_len: usize) -> SearchMatch {
    SearchMatch {
        line,
        col: utf16_len(&text[..byte]),
        len: utf16_len(&text[byte..byte + byte_len]),
    }
}

// Read lines [from, to) via the checkpoint index. `to` is capped at the
// next checkpoint boundary internally by the caller passing ranges.
fn read_line_range<R: BufRead + Seek>(
    reader: &mut R,
    offsets: &[u64],
    from: usize,
    to: usize,
) -> Result<Vec<String>, String> {
    let mut out = Vec::with_capacity(to - from);
    let mut current = from;
    let mut line = String::new();
    while current < to {
        let checkpoint = current / LINE_INDEX_INTERVAL;
        let Some(&offset) = offsets.get(checkpoint) else {
            return Err("Line is not indexed yet".to_string());
        };
        reader
            .seek(SeekFrom::Start(offset))
            .map_err(|e| e.to_string())?;
        let chunk_end = ((checkpoint + 1) * LINE_INDEX_INTERVAL).min(to);
        let mut at_line = checkpoint * LINE_INDEX_INTERVAL;
        while at_line < current {
            line.clear();
            let bytes = reader.read_line(&mut line).map_err(read_error)?;
            if bytes == 0 {
                return Err("File changed while reading".to_string());
            }
            at_line += 1;
        }
        while current < chunk_end {
            line.clear();
            let bytes = reader.read_line(&mut line).map_err(read_error)?;
            if bytes == 0 {
                return Err("File changed while reading".to_string());
            }
            out.push(trim_line_end(std::mem::take(&mut line)));
            current += 1;
        }
    }
    Ok(out)
}

// Search lines 0..line_count with `re` (per-line matching).
// Forward returns the first match whose start (line, col) is >= the given
// position; backward returns the last match whose start is < it. Cols are
// in UTF-16 code units.
fn search_indexed<R: BufRead + Seek>(
    reader: &mut R,
    offsets: &[u64],
    line_count: usize,
    re: &regex::Regex,
    line: usize,
    col: usize,
    backward: bool,
    cancel: &AtomicBool,
) -> Result<Option<SearchMatch>, String> {
    if line_count == 0 {
        return Ok(None);
    }
    if !backward {
        if line >= line_count {
            return Ok(None);
        }
        let mut current = line;
        while current < line_count {
            if cancel.load(Ordering::Relaxed) {
                return Ok(None);
            }
            let chunk_end = ((current / LINE_INDEX_INTERVAL) + 1) * LINE_INDEX_INTERVAL;
            let lines = read_line_range(reader, offsets, current, chunk_end.min(line_count))?;
            for (k, text) in lines.iter().enumerate() {
                let line_index = current + k;
                for (byte, len) in find_matches(re, text) {
                    let m = search_match(line_index, text, byte, len);
                    if m.line > line || (m.line == line && m.col >= col) {
                        return Ok(Some(m));
                    }
                }
            }
            current = chunk_end;
        }
        Ok(None)
    } else {
        if line == 0 && col == 0 {
            return Ok(None);
        }
        // Highest line that can hold a match starting before (line, col).
        let last_line = line.min(line_count - 1);
        let mut checkpoint = last_line / LINE_INDEX_INTERVAL;
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Ok(None);
            }
            let chunk_start = checkpoint * LINE_INDEX_INTERVAL;
            let chunk_end = (chunk_start + LINE_INDEX_INTERVAL).min(last_line + 1);
            let lines = read_line_range(reader, offsets, chunk_start, chunk_end)?;
            for (k, text) in lines.iter().enumerate().rev() {
                let line_index = chunk_start + k;
                for &(byte, len) in find_matches(re, text).iter().rev() {
                    let m = search_match(line_index, text, byte, len);
                    if m.line < line || (m.line == line && m.col < col) {
                        return Ok(Some(m));
                    }
                }
            }
            if checkpoint == 0 {
                return Ok(None);
            }
            checkpoint -= 1;
        }
    }
}

#[tauri::command(async)]
fn search_text_file(
    file_id: u64,
    query: String,
    line: usize,
    col: usize,
    backward: bool,
    regex: bool,
    case_sensitive: bool,
    state: tauri::State<'_, Mutex<PagerState>>,
) -> Result<Option<SearchMatch>, String> {
    let indexed = current_indexed(state.inner(), file_id)?;
    if query.is_empty() {
        return Ok(None);
    }
    let pattern = if regex {
        query.clone()
    } else {
        regex::escape(&query)
    };
    let re = regex::RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|e| {
            format!(
                "Bad regex: {}",
                e.to_string().lines().last().unwrap_or_default().trim_start_matches("error: ")
            )
        })?;
    let (offsets, line_count, path, cancel) = {
        let scan = indexed
            .scan
            .lock()
            .map_err(|_| "File scan state unavailable".to_string())?;
        if let Some(error) = &scan.error {
            return Err(error.clone());
        }
        (
            scan.offsets.clone(),
            scan.final_line_count.unwrap_or(scan.scanned_lines),
            indexed.path.clone(),
            Arc::clone(&indexed.cancel),
        )
    };
    // A fresh reader so a long search doesn't block line reads.
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(file);
    search_indexed(
        &mut reader,
        &offsets,
        line_count,
        &re,
        line,
        col,
        backward,
        &cancel,
    )
}

struct RubyHost {
    session: Mutex<Result<Session, String>>,
    version: Arc<Mutex<Option<String>>>,
}

#[tauri::command(async)]
fn ruby_check(code: String, host: tauri::State<'_, RubyHost>) -> Result<bool, String> {
    let session = host.session.lock().map_err(|_| "ruby state unavailable")?;
    session.as_ref().map_err(Clone::clone)?.check(&code)
}

#[tauri::command(async)]
fn ruby_eval(code: String, host: tauri::State<'_, RubyHost>) -> Result<u64, String> {
    let session = host.session.lock().map_err(|_| "ruby state unavailable")?;
    session.as_ref().map_err(Clone::clone)?.eval(&code)
}

#[tauri::command(async)]
fn ruby_stdin(text: String, host: tauri::State<'_, RubyHost>) -> Result<(), String> {
    let session = host.session.lock().map_err(|_| "ruby state unavailable")?;
    session.as_ref().map_err(Clone::clone)?.stdin(&text)
}

#[tauri::command(async)]
fn ruby_interrupt(host: tauri::State<'_, RubyHost>) -> Result<String, String> {
    let session = host.session.lock().map_err(|_| "ruby state unavailable")?;
    Ok(session.as_ref().map_err(Clone::clone)?.interrupt().to_string())
}

fn restart_ruby(host: &RubyHost) -> Result<(), String> {
    let session = host.session.lock().map_err(|_| "ruby state unavailable")?;
    session.as_ref().map_err(Clone::clone)?.kill()
}

#[tauri::command(async)]
fn ruby_restart(host: tauri::State<'_, RubyHost>) -> Result<(), String> {
    restart_ruby(&host)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RubyStatus {
    ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[tauri::command]
fn ruby_status(host: tauri::State<'_, RubyHost>) -> RubyStatus {
    let session = host.session.lock().ok();
    let (ready, error) = match session.as_deref() {
        Some(Ok(_)) => (true, None),
        Some(Err(e)) => (false, Some(e.clone())),
        None => (false, Some("ruby state unavailable".to_string())),
    };
    RubyStatus {
        ready,
        version: host.version.lock().ok().and_then(|v| v.clone()),
        error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufReader, Cursor, Read};

    fn read_lines(bytes: &[u8], indices: &[usize]) -> (usize, Vec<String>) {
        let mut cursor = BufReader::new(Cursor::new(bytes.to_vec()));
        let (offsets, line_count) = index_lines(&mut cursor).unwrap();
        let lines = read_indexed_lines(&mut cursor, &offsets, line_count, indices).unwrap();
        (line_count, lines)
    }

    struct GatedRead {
        data: &'static [u8],
        pos: usize,
        gate_at: usize,
        gate: Arc<AtomicBool>,
    }

    impl Read for GatedRead {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if buf.is_empty() || self.pos >= self.data.len() {
                return Ok(0);
            }
            while self.pos == self.gate_at && !self.gate.load(Ordering::Relaxed) {
                std::thread::yield_now();
            }
            buf[0] = self.data[self.pos];
            self.pos += 1;
            Ok(1)
        }
    }

    #[test]
    fn background_scan_publishes_progress_before_final_count() {
        let gate = Arc::new(AtomicBool::new(false));
        let scan = Arc::new(Mutex::new(ScanState::default()));
        let cancel = Arc::new(AtomicBool::new(false));
        let mut input = BufReader::new(GatedRead {
            data: b"first\nsecond\n",
            pos: 0,
            gate_at: b"first\n".len(),
            gate: Arc::clone(&gate),
        });
        let thread_scan = Arc::clone(&scan);
        let thread_cancel = Arc::clone(&cancel);
        let handle =
            std::thread::spawn(move || scan_reader(&mut input, &thread_scan, &thread_cancel));

        for _ in 0..1000 {
            if scan.lock().unwrap().scanned_lines == 1 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        {
            let state = scan.lock().unwrap();
            assert_eq!(state.scanned_lines, 1);
            assert_eq!(state.final_line_count, None);
            assert_eq!(state.offsets, vec![0]);
        }

        gate.store(true, Ordering::Relaxed);
        assert!(handle.join().unwrap().unwrap());
        let state = scan.lock().unwrap();
        assert_eq!(state.scanned_lines, 2);
        assert_eq!(state.final_line_count, Some(2));
    }

    #[test]
    fn reads_scanned_lines_before_final_count() {
        let data = (0..200)
            .map(|line| format!("{line:03}\n"))
            .collect::<String>();
        let path = std::env::temp_dir().join(format!(
            "rls-pending-lines-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&path, data).unwrap();
        let file = std::fs::File::open(&path).unwrap();
        let indexed = IndexedFile {
            path: path.clone(),
            reader: Mutex::new(BufReader::new(file)),
            scan: Arc::new(Mutex::new(ScanState {
                offsets: vec![0, 512],
                scanned_lines: 130,
                final_line_count: None,
                error: None,
            })),
            cancel: Arc::new(AtomicBool::new(false)),
        };

        assert_eq!(
            read_open_lines(&indexed, &[0, 128, 129]).unwrap(),
            vec!["000", "128", "129"]
        );
        assert_eq!(
            read_open_lines(&indexed, &[130]).unwrap_err(),
            "Line is not indexed yet"
        );
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn reads_lines_through_sparse_seek_index() {
        let data = (0..300)
            .map(|line| format!("line {line}\n"))
            .collect::<String>();
        let (line_count, lines) = read_lines(data.as_bytes(), &[0, 127, 128, 255, 299]);
        assert_eq!(line_count, 300);
        assert_eq!(
            lines,
            vec!["line 0", "line 127", "line 128", "line 255", "line 299"]
        );
    }

    #[test]
    fn matches_existing_line_count_and_crlf_behavior() {
        assert_eq!(read_lines(b"", &[]).0, 0);
        assert_eq!(read_lines(b"a\n", &[0]).0, 1);
        assert_eq!(read_lines(b"a\n\n", &[0, 1]).0, 2);

        let (line_count, lines) = read_lines(b"a\r\nb\r\n\r\nc", &[0, 1, 2, 3]);
        assert_eq!(line_count, 4);
        assert_eq!(lines, vec!["a", "b", "", "c"]);
    }

    #[cfg(unix)]
    #[test]
    fn formats_mode_strings() {
        const S_IFREG: u32 = libc::S_IFREG as u32;
        const S_IFDIR: u32 = libc::S_IFDIR as u32;
        const S_IFLNK: u32 = libc::S_IFLNK as u32;
        assert_eq!(format_mode(S_IFREG | 0o644), "-rw-r--r--");
        assert_eq!(format_mode(S_IFDIR | 0o755), "drwxr-xr-x");
        assert_eq!(format_mode(S_IFLNK | 0o777), "lrwxrwxrwx");
        assert_eq!(format_mode(S_IFREG | 0o4755), "-rwsr-xr-x");
        assert_eq!(format_mode(S_IFREG | 0o4644), "-rwSr--r--");
        assert_eq!(format_mode(S_IFDIR | 0o1777), "drwxrwxrwt");
        assert_eq!(format_mode(S_IFDIR | 0o2750), "drwxr-s---");
    }

    #[test]
    fn rejects_binary_files() {
        let mut cursor = Cursor::new(vec![b'a', b'\n', 0xff]);
        assert_eq!(
            index_lines(&mut cursor).unwrap_err(),
            "Can't open a binary file"
        );

        let mut cursor = Cursor::new(vec![b'a', 0, b'\n']);
        assert_eq!(
            index_lines(&mut cursor).unwrap_err(),
            "Can't open a binary file"
        );
    }

    fn search_re(
        bytes: &[u8],
        query: &str,
        regex_mode: bool,
        case_sensitive: bool,
        line: usize,
        col: usize,
        backward: bool,
    ) -> Result<Option<SearchMatch>, String> {
        let mut cursor = BufReader::new(Cursor::new(bytes.to_vec()));
        let (offsets, line_count) = index_lines(&mut cursor).unwrap();
        let cancel = AtomicBool::new(false);
        let pattern = if regex_mode {
            query.to_string()
        } else {
            regex::escape(query)
        };
        let re = regex::RegexBuilder::new(&pattern)
            .case_insensitive(!case_sensitive)
            .build()
            .map_err(|e| format!("Bad regex: {}", e))?;
        search_indexed(
            &mut cursor,
            &offsets,
            line_count,
            &re,
            line,
            col,
            backward,
            &cancel,
        )
    }

    fn search(
        bytes: &[u8],
        query: &str,
        line: usize,
        col: usize,
        backward: bool,
    ) -> Option<SearchMatch> {
        search_re(bytes, query, false, false, line, col, backward).unwrap()
    }

    fn m(line: usize, col: usize, len: usize) -> Option<SearchMatch> {
        Some(SearchMatch { line, col, len })
    }

    #[test]
    fn search_forward_and_backward() {
        let data = b"foo bar\nbaz foo\nlast foo\n";
        // Forward from the start finds the first occurrence.
        // Forward is inclusive of the from position: the match at (0, 0)
        // is found even though the search starts there.
        assert_eq!(search(data, "foo", 0, 0, false), m(0, 0, 3));
        // Forward from just past it skips to the next line's match.
        assert_eq!(search(data, "foo", 0, 1, false), m(1, 4, 3));
        // Backward from the end finds the last occurrence.
        assert_eq!(search(data, "foo", 3, 0, true), m(2, 5, 3));
        // Backward is exclusive of the from position.
        assert_eq!(search(data, "foo", 2, 5, true), m(1, 4, 3));
        // Backward from (0, 0) has nothing before it.
        assert_eq!(search(data, "foo", 0, 0, true), None);
        // Backward from mid-line 0 still finds earlier matches on line 0.
        assert_eq!(search(b"foo foo\n", "foo", 0, 4, true), m(0, 0, 3));
    }

    #[test]
    fn search_multiple_matches_one_line() {
        let data = b"aa aa aa\n";
        assert_eq!(search(data, "aa", 0, 0, false), m(0, 0, 2));
        assert_eq!(search(data, "aa", 0, 3, false), m(0, 3, 2));
        // Overlapping occurrences are reported.
        assert_eq!(search(b"aaa\n", "aa", 0, 1, false), m(0, 1, 2));
        assert_eq!(search(data, "aa", 0, 6, true), m(0, 3, 2));
    }

    #[test]
    fn search_is_ascii_case_insensitive() {
        let data = b"Foo fOO bar\n";
        assert_eq!(search(data, "foo", 0, 0, false), m(0, 0, 3));
        assert_eq!(search(data, "FOO", 0, 1, false), m(0, 4, 3));
        assert_eq!(search(data, "Bar", 0, 0, false), m(0, 8, 3));
    }

    #[test]
    fn search_reports_utf16_columns() {
        // "é😀foo": é = 2 bytes/1 unit, 😀 = 4 bytes/2 units, foo at byte 6.
        let data = "é\u{1F600}foo x\n".as_bytes();
        assert_eq!(search(data, "foo", 0, 0, false), m(0, 3, 3));
        // A match after a multibyte query still reports UTF-16 len.
        let data = "x \u{1F600}y \u{1F600}\n".as_bytes();
        assert_eq!(search(data, "\u{1F600}", 0, 0, false), m(0, 2, 2));
        // Col comparisons are in UTF-16 units: from col 3 the next match
        // is the second emoji at col 6.
        assert_eq!(search(data, "\u{1F600}", 0, 3, false), m(0, 6, 2));
    }

    #[test]
    fn search_crosses_checkpoints() {
        let mut data = String::new();
        for i in 0..300 {
            data.push_str(&format!("line {i}\n"));
        }
        data.push_str("needle here\n");
        for i in 301..400 {
            data.push_str(&format!("line {i}\n"));
        }
        let bytes = data.as_bytes();
        assert_eq!(search(bytes, "needle", 0, 0, false), m(300, 0, 6));
        // Backward from the end crosses multiple 128-line checkpoints.
        assert_eq!(search(bytes, "needle", 401, 0, true), m(300, 0, 6));
        // Forward search starting mid-file; "line 39" also prefixes 390.
        assert_eq!(search(bytes, "line 39", 150, 0, false), m(390, 0, 7));
    }

    #[test]
    fn search_not_found_and_edges() {
        let data = b"hello\nworld\n";
        assert_eq!(search(data, "zzz", 0, 0, false), None);
        assert_eq!(search(data, "zzz", 2, 0, true), None);
        assert_eq!(search(data, "hello", 1, 0, false), None); // only match is before
        assert_eq!(search(data, "", 0, 0, false), None);
        assert_eq!(search(b"", "x", 0, 0, false), None);
        assert_eq!(search(b"", "x", 0, 0, true), None);
    }

    #[test]
    fn search_regex_patterns() {
        let data = b"foo f1o bar\naxc abc\n";
        assert_eq!(search_re(data, "f.o", true, true, 0, 0, false).unwrap(), m(0, 0, 3));
        assert_eq!(search_re(data, "f.o", true, true, 0, 1, false).unwrap(), m(0, 4, 3));
        assert_eq!(search_re(data, "a.c", true, true, 0, 0, false).unwrap(), m(1, 0, 3));
        assert_eq!(search_re(data, r"\d", true, true, 0, 0, false).unwrap(), m(0, 5, 1));
        // In plain mode metacharacters are literal.
        assert_eq!(search(data, "a.c", 0, 0, false), None);
        assert_eq!(search(b"a.c abc\n", "a.c", 0, 0, false), m(0, 0, 3));
    }

    #[test]
    fn search_case_sensitivity() {
        let data = b"Foo fOO\n";
        // Plain mode: ignore-case default, case-sensitive on request.
        assert_eq!(search_re(data, "fOO", false, true, 0, 0, false).unwrap(), m(0, 4, 3));
        assert_eq!(search_re(data, "foo", false, false, 0, 0, false).unwrap(), m(0, 0, 3));
        // Regex mode: same flag behavior.
        assert_eq!(search_re(data, "fOO", true, true, 0, 0, false).unwrap(), m(0, 4, 3));
        assert_eq!(search_re(data, "foo", true, false, 0, 0, false).unwrap(), m(0, 0, 3));
        // Unicode case folding: É matches é when ignoring case.
        let accented = "Élan élan\n".as_bytes();
        assert_eq!(search(accented, "é", 0, 0, false), m(0, 0, 1));
        assert_eq!(search_re(accented, "é", false, true, 0, 0, false).unwrap(), m(0, 5, 1));
    }

    #[test]
    fn search_zero_length_and_invalid_regex() {
        // A pattern that only matches empty strings finds nothing.
        assert_eq!(search_re(b"abc\n", "x*", true, true, 0, 0, false).unwrap(), None);
        assert_eq!(search_re(b"abc\n", "x*", true, true, 1, 0, true).unwrap(), None);
        // Invalid regex is an error.
        let err = search_re(b"abc\n", "a(", true, true, 0, 0, false).unwrap_err();
        assert!(err.starts_with("Bad regex:"), "{err}");
    }
}

fn submenu_position<R: tauri::Runtime>(
    menu: &tauri::menu::Menu<R>,
    label: &str,
) -> tauri::Result<Option<usize>> {
    for (index, item) in menu.items()?.iter().enumerate() {
        if let MenuItemKind::Submenu(submenu) = item {
            if submenu.text()? == label {
                return Ok(Some(index));
            }
        }
    }
    Ok(None)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(Mutex::new(PagerState::default()))
        .manage(StateStore::at_startup())
        .manage(HistoryMenuState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            current_dir,
            load_rls_state,
            save_rls_state,
            load_rls_history,
            rls_history_available,
            list_dir,
            list_dir_tree,
            open_text_file,
            text_file_status,
            read_text_lines,
            close_text_file,
            search_text_file,
            ruby_check,
            ruby_eval,
            ruby_stdin,
            ruby_interrupt,
            ruby_restart,
            ruby_status
        ])
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
        })
        .on_menu_event(|app, event| {
            if event.id() == "open" {
                let _ = app.emit("menu-open", ());
            } else if event.id() == "browse-history" {
                let _ = app.emit("menu-browse-history", ());
            } else if event.id() == "restart-ruby" {
                let result = app
                    .try_state::<RubyHost>()
                    .ok_or_else(|| "ruby state unavailable".to_string())
                    .and_then(|host| restart_ruby(&host));
                if let Err(error) = result {
                    let _ = app.emit(
                        "ruby-event",
                        RubyEvent::Output {
                            stream: Stream::Stderr,
                            text: format!("rls: restart ruby failed: {error}\n"),
                        },
                    );
                }
            }
        })
        .setup(|app| {
            let menu = tauri::menu::Menu::default(app.handle())?;
            let open_item = MenuItem::with_id(app, "open", "Open...", true, Some("CmdOrCtrl+O"))?;
            let initial_history_available = app.state::<StateStore>().has_history();
            let browse_history_item = MenuItem::with_id(
                app,
                "browse-history",
                "Browse History",
                initial_history_available,
                None::<&str>,
            )?;
            if let Some(history_menu) = app.try_state::<HistoryMenuState>() {
                if let Ok(mut item) = history_menu.item.lock() {
                    *item = Some(browse_history_item.clone());
                }
            }
            let restart_ruby_item =
                MenuItem::with_id(app, "restart-ruby", "Restart Ruby", true, None::<&str>)?;
            let mut file_menu = None;
            for item in menu.items()? {
                if let MenuItemKind::Submenu(s) = item {
                    if s.text()? == "File" {
                        file_menu = Some(s);
                        break;
                    }
                }
            }
            if let Some(file_menu) = file_menu {
                file_menu.insert(&open_item, 0)?;
                file_menu.insert(&PredefinedMenuItem::separator(app)?, 1)?;
            } else {
                menu.insert(&Submenu::with_items(app, "File", true, &[&open_item])?, 0)?;
            }
            if submenu_position(&menu, "View")?.is_none() {
                let fullscreen = PredefinedMenuItem::fullscreen(app, None)?;
                let view_menu = Submenu::with_items(app, "View", true, &[&fullscreen])?;
                let position = submenu_position(&menu, "Window")?
                    .unwrap_or(menu.items()?.len());
                menu.insert(&view_menu, position)?;
            }
            let ruby_menu = Submenu::with_items(
                app,
                "Ruby",
                true,
                &[&browse_history_item, &restart_ruby_item],
            )?;
            let position = submenu_position(&menu, "View")?.unwrap_or(menu.items()?.len());
            menu.insert(&ruby_menu, position)?;
            app.set_menu(menu)?;

            let window = app
                .get_webview_window("main")
                .expect("main window should exist");
            if let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) {
                let screen = monitor.size();
                window.set_size(PhysicalSize::new(
                    screen.width * 3 / 5,
                    screen.height * 3 / 5,
                ))?;
                window.center()?;
            }
            window.show()?;

            let version = Arc::new(Mutex::new(None));
            let version_sink = Arc::clone(&version);
            let handle = app.handle().clone();
            let sink = Arc::new(move |ev: RubyEvent| {
                if let RubyEvent::Started { version: v, .. } = &ev {
                    if let Ok(mut slot) = version_sink.lock() {
                        *slot = Some(v.clone());
                    }
                }
                let _ = handle.emit("ruby-event", &ev);
            });
            let session = Session::spawn(SessionConfig::default(), sink);
            if let Err(e) = &session {
                let _ = app.emit(
                    "ruby-event",
                    RubyEvent::Unavailable {
                        message: e.clone(),
                    },
                );
            }
            app.manage(RubyHost {
                session: Mutex::new(session),
                version,
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
