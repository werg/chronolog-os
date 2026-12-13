//! Direct-mapped dispatch for both native JITs. Remember occupied slots so a
//! fence or address invalidation need not rewrite the entire 64–80 KiB table.
const SLOTS: usize = 2048;

pub(crate) struct JitChain<T> {
    entries: Box<[Option<T>; SLOTS]>,
    occupied: Vec<u16>,
}

impl<T: Copy> JitChain<T> {
    pub fn new() -> Self {
        Self {
            entries: vec![None; SLOTS]
                .into_boxed_slice()
                .try_into()
                .unwrap_or_else(|_| unreachable!()),
            occupied: Vec::new(),
        }
    }

    #[inline(always)]
    pub fn get(&self, key: u64) -> Option<&T> {
        self.entries[key as usize & (SLOTS - 1)].as_ref()
    }

    #[inline(always)]
    pub fn insert(&mut self, key: u64, entry: T) {
        let index = key as usize & (SLOTS - 1);
        if self.entries[index].replace(entry).is_none() {
            self.occupied.push(index as u16);
        }
    }

    pub fn clear(&mut self) {
        for index in self.occupied.drain(..) {
            self.entries[index as usize] = None;
        }
    }
}

#[test]
fn jit_chain_invalidates_colliding_and_reused_slots() {
    let mut chain = JitChain::new();
    for round in 0..2 {
        chain.insert(0, 7);
        chain.insert(SLOTS as u64, round);
        chain.insert(u64::MAX, 42);
        assert_eq!(chain.occupied.len(), 2);
        assert_eq!(chain.get(0), Some(&round));
        assert_eq!(chain.get(u64::MAX), Some(&42));
        chain.clear();
        assert!(chain.get(0).is_none());
        assert!(chain.get(u64::MAX).is_none());
        assert!(chain.occupied.is_empty());
    }
}
