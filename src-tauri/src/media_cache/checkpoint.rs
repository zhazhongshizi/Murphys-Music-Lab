use super::*;

impl MediaCache {
    pub(crate) fn checkpoint(&self) {
        let mut index = self.index.lock().unwrap();
        if !index.available || index.pending_bytes != 0 {
            return;
        }
        // Called only at process exit. Fence pending publications before writing.
        index.available = false;
        index.epoch = index.epoch.wrapping_add(1);
        if index.entries.len() > MAX_INDEX_ROWS {
            return;
        }
        let mut bytes = Vec::with_capacity(index.entries.len() * ROW_BYTES + 32);
        for (used, name) in &index.lru {
            if !owned_block(name) {
                return;
            }
            bytes.extend_from_slice(name.as_bytes());
            bytes.extend_from_slice(&index.entries[name].allocation.to_le_bytes());
            let ms = used
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis();
            bytes.extend_from_slice(&(ms as u64).to_le_bytes());
        }
        let checksum = Sha256::digest(&bytes);
        bytes.extend_from_slice(&checksum);
        let path = self.root.join(INDEX_FILE);
        if let Ok(mut file) = OpenOptions::new().write(true).create_new(true).open(path) {
            let _ = file.write_all(&bytes).and_then(|_| file.sync_all());
        }
    }
}

pub(super) const INDEX_FILE: &str = "block-index-v1.bin";
const NAME_BYTES: usize = 64 + 1 + 16 + 4;
const ROW_BYTES: usize = NAME_BYTES + 16;
const MAX_INDEX_ROWS: usize = 800_000;
type RestoredIndex = (HashMap<String, Entry>, BTreeSet<(SystemTime, String)>, u64);

pub(super) fn restore_index(root: &Path) -> Option<RestoredIndex> {
    let directory = fs::symlink_metadata(root).ok()?;
    if !directory.is_dir() || directory.file_type().is_symlink() {
        return None;
    }
    let path = root.join(INDEX_FILE);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let fresh = directory.modified().ok()? <= meta.modified().ok()?;
    let len = usize::try_from(meta.len()).ok()?;
    let valid_size =
        (32..=MAX_INDEX_ROWS * ROW_BYTES + 32).contains(&len) && (len - 32) % ROW_BYTES == 0;
    let mut bytes = Vec::new();
    if fresh && valid_size {
        fs::File::open(&path)
            .ok()?
            .take(len as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
    }
    fs::remove_file(path).ok()?;
    if !valid_size || bytes.len() != len {
        return None;
    }
    let (rows, checksum) = bytes.split_at(len - 32);
    if &Sha256::digest(rows)[..] != checksum {
        return None;
    }
    let mut entries = HashMap::with_capacity(rows.len() / ROW_BYTES);
    let mut lru = Vec::with_capacity(entries.capacity().min(MAX_INDEX_ROWS));
    let mut total = 0;
    for row in rows.chunks_exact(ROW_BYTES) {
        let name = std::str::from_utf8(&row[..NAME_BYTES]).ok()?.to_owned();
        let size = u64::from_le_bytes(row[NAME_BYTES..NAME_BYTES + 8].try_into().ok()?);
        let ms = u64::from_le_bytes(row[NAME_BYTES + 8..].try_into().ok()?);
        if !owned_block(&name)
            || !(allocation(33)..=allocation(MAX_BLOCK_FILE)).contains(&size)
            || size % FILE_OVERHEAD != 0
        {
            return None;
        }
        let used = SystemTime::UNIX_EPOCH.checked_add(Duration::from_millis(ms))?;
        if entries
            .insert(
                name.clone(),
                Entry {
                    allocation: size,
                    used,
                },
            )
            .is_some()
        {
            return None;
        }
        lru.push((used, name));
        total += size;
    }
    Some((entries, lru.into_iter().collect(), total))
}
