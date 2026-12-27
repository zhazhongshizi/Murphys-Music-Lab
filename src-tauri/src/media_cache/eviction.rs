use super::*;

impl MediaCache {
    pub(super) fn can_write(index: &Index, name: &str, epoch: u64, background: bool) -> bool {
        index.available
            && index.epoch == epoch
            && index.preferences.enabled
            && (!background || index.preferences.preload_enabled)
            && !index.entries.contains_key(name)
    }

    pub(super) fn can_admit(
        index: &Index,
        allocation: u64,
        replaced: u64,
        background: bool,
    ) -> bool {
        let live = if background { index.used } else { 0 };
        index.fits(live + index.pending_bytes - replaced + allocation)
    }

    pub(super) fn make_room(&self, index: &mut Index, additional: u64, replaced: u64) -> bool {
        let after = index.pending_bytes - replaced + additional;
        if index.fits(index.used + after) {
            return true;
        }
        while let Some((_, name)) = index.lru.first().cloned() {
            let before = index.used;
            self.remove(index, &name);
            if index.used == before {
                return false;
            }
            if index.fits(index.used + after) {
                return true;
            }
        }
        false
    }

    pub(super) fn remove(&self, index: &mut Index, name: &str) {
        match fs::remove_file(self.root.join(name)) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return,
            _ => {}
        }
        if let Some(entry) = index.entries.remove(name) {
            index.lru.remove(&(entry.used, name.to_owned()));
            index.used -= entry.allocation;
        }
    }
}
