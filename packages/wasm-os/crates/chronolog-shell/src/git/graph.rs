//! `git log --graph`: the line-by-line state machine of Git's graph.c, for commits of up to two
//! parents.

#[derive(Clone, Copy, PartialEq)]
enum State {
    Padding,
    Commit,
    PostMerge,
    Collapsing,
}

pub struct Graph {
    commit: String,
    parents: Vec<String>,
    columns: Vec<String>,
    new_columns: Vec<String>,
    mapping: Vec<i32>,
    old_mapping: Vec<i32>,
    state: State,
    prev_state: State,
    width: usize,
    commit_index: usize,
    prev_commit_index: usize,
    merge_layout: i32,
    edges_added: i32,
    prev_edges_added: i32,
}

impl Graph {
    pub fn new() -> Graph {
        Graph {
            commit: String::new(), parents: Vec::new(), columns: Vec::new(), new_columns: Vec::new(), mapping: Vec::new(), old_mapping: Vec::new(),
            state: State::Padding, prev_state: State::Padding, width: 0, commit_index: 0, prev_commit_index: 0, merge_layout: 0, edges_added: 0, prev_edges_added: 0,
        }
    }

    pub fn update(&mut self, commit: &str, parents: &[String]) {
        self.commit = commit.to_string();
        self.parents = parents.to_vec();
        self.prev_commit_index = self.commit_index;
        self.update_columns();
        self.state = State::Commit;
    }

    fn insert(&mut self, commit: &str, idx: i32) {
        let i = self.new_columns.iter().position(|c| c == commit).unwrap_or_else(|| {
            self.new_columns.push(commit.to_string());
            self.new_columns.len() - 1
        }) as i32;
        let mapping_idx;
        if self.parents.len() > 1 && idx > -1 && self.merge_layout == -1 {
            let dist = idx - i;
            let shift = if dist > 1 { 2 * dist - 3 } else { 1 };
            self.merge_layout = i32::from(dist <= 0);
            self.edges_added = self.parents.len() as i32 + self.merge_layout - 2;
            mapping_idx = self.width as i32 + (self.merge_layout - 1) * shift;
            self.width += 2 * self.merge_layout as usize;
        } else if self.edges_added > 0 && self.width >= 2 && self.mapping.get(self.width - 2) == Some(&i) {
            mapping_idx = self.width as i32 - 2;
            self.edges_added = -1;
        } else {
            mapping_idx = self.width as i32;
            self.width += 2;
        }
        let at = mapping_idx.max(0) as usize;
        if at >= self.mapping.len() { self.mapping.resize(at + 1, -1); }
        self.mapping[at] = i;
    }

    fn update_columns(&mut self) {
        self.columns = std::mem::take(&mut self.new_columns);
        let max = 2 * (self.columns.len() + self.parents.len()) + 2;
        self.mapping = vec![-1; max];
        self.old_mapping = vec![-1; max];
        self.width = 0;
        self.prev_edges_added = self.edges_added;
        self.edges_added = 0;
        let mut seen = false;
        let mut in_columns = true;
        for i in 0..=self.columns.len() {
            let column = if i == self.columns.len() {
                if seen { break; }
                in_columns = false;
                self.commit.clone()
            } else {
                self.columns[i].clone()
            };
            if column == self.commit {
                seen = true;
                self.commit_index = i;
                self.merge_layout = -1;
                for parent in self.parents.clone() { self.insert(&parent, i as i32); }
                // A commit without parents still takes a column
                if self.parents.is_empty() { self.width += 2; }
            } else {
                self.insert(&column, -1);
            }
        }
        let _ = in_columns;
        while self.mapping.len() > 1 && self.mapping.last() == Some(&-1) { self.mapping.pop(); }
    }

    fn mapping_correct(&self) -> bool {
        self.mapping.iter().enumerate().all(|(i, &t)| t < 0 || t as usize == i / 2)
    }

    fn set_state(&mut self, state: State) {
        self.prev_state = self.state;
        self.state = state;
    }

    /// The line that stands before a commit's own, between two entries of a log.
    pub fn padding(&self) -> String {
        let mut line = "| ".repeat(self.columns.len());
        while line.len() < self.width { line.push(' '); }
        line
    }

    pub fn finished(&self) -> bool {
        self.state == State::Padding
    }

    /// The next line of the graph, padded to the width of this commit's lines.
    pub fn line(&mut self) -> (String, bool) {
        let mut line = String::new();
        let mut is_commit = false;
        match self.state {
            State::Padding => {
                for _ in &self.new_columns { line.push_str("| "); }
                self.prev_state = State::Padding;
            }
            State::Commit => {
                is_commit = true;
                self.commit_line(&mut line);
                let next = if self.parents.len() > 1 { State::PostMerge } else if self.mapping_correct() { State::Padding } else { State::Collapsing };
                self.set_state(next);
            }
            State::PostMerge => {
                self.post_merge_line(&mut line);
                let next = if self.mapping_correct() { State::Padding } else { State::Collapsing };
                self.set_state(next);
            }
            State::Collapsing => self.collapsing_line(&mut line),
        }
        while line.len() < self.width { line.push(' '); }
        (line, is_commit)
    }

    fn commit_line(&self, line: &mut String) {
        let mut seen = false;
        for i in 0..=self.columns.len() {
            let column = if i == self.columns.len() {
                if seen { break; }
                &self.commit
            } else {
                &self.columns[i]
            };
            if *column == self.commit {
                seen = true;
                line.push('*');
            } else if seen && self.edges_added > 1 {
                line.push('\\');
            } else if seen && self.edges_added == 1 {
                line.push(if self.prev_state == State::PostMerge && self.prev_edges_added > 0 && self.prev_commit_index < i { '\\' } else { '|' });
            } else if self.prev_state == State::Collapsing && self.old_mapping.get(2 * i + 1) == Some(&(i as i32)) && self.mapping.get(2 * i).is_some_and(|&m| m < i as i32) {
                line.push('/');
            } else {
                line.push('|');
            }
            line.push(' ');
        }
    }

    fn post_merge_line(&self, line: &mut String) {
        let first_parent = self.parents.first().cloned().unwrap_or_default();
        let mut seen = false;
        let mut parent_seen = false;
        for i in 0..=self.columns.len() {
            let column = if i == self.columns.len() {
                if seen { break; }
                &self.commit
            } else {
                &self.columns[i]
            };
            if *column == self.commit {
                seen = true;
                let mut idx = self.merge_layout.max(0) as usize;
                for j in 0..self.parents.len() {
                    line.push(['/', '|', '\\'][idx.min(2)]);
                    if idx == 2 {
                        if self.edges_added > 0 || j + 1 < self.parents.len() { line.push(' '); }
                    } else {
                        idx += 1;
                    }
                }
                if self.edges_added == 0 { line.push(' '); }
            } else if seen {
                line.push(if self.edges_added > 0 { '\\' } else { '|' });
                line.push(' ');
            } else {
                line.push('|');
                if self.merge_layout != 0 || i + 1 != self.commit_index {
                    line.push(if parent_seen { '_' } else { ' ' });
                }
            }
            if *column == first_parent { parent_seen = true; }
        }
    }

    fn collapsing_line(&mut self, line: &mut String) {
        let mut used_horizontal = false;
        let (mut edge, mut edge_target) = (-1i32, -1i32);
        let old = std::mem::replace(&mut self.mapping, Vec::new());
        self.mapping = vec![-1; old.len()];
        for (i, &target) in old.iter().enumerate() {
            if target < 0 { continue; }
            if target as usize * 2 == i {
                self.mapping[i] = target;
            } else if i >= 1 && self.mapping[i - 1] < 0 {
                self.mapping[i - 1] = target;
                if edge == -1 {
                    edge = i as i32;
                    edge_target = target;
                    let mut j = target as usize * 2 + 3;
                    while j + 2 < i { self.mapping[j] = target; j += 2; }
                }
            } else if i >= 2 && self.mapping[i - 1] != target {
                self.mapping[i - 2] = target;
                if edge == -1 {
                    edge_target = target;
                    edge = i as i32 - 1;
                    let mut j = target as usize * 2 + 3;
                    while j + 2 < i { self.mapping[j] = target; j += 2; }
                }
            }
        }
        self.old_mapping = self.mapping.clone();
        if self.mapping.last() == Some(&-1) { self.mapping.pop(); }
        for i in 0..self.mapping.len() {
            let target = self.mapping[i];
            if target < 0 {
                line.push(' ');
            } else if target as usize * 2 == i {
                line.push('|');
            } else if target == edge_target && i as i32 != edge - 1 {
                if i != target as usize * 2 + 3 { self.mapping[i] = -1; }
                used_horizontal = true;
                line.push('_');
            } else {
                if used_horizontal && (i as i32) < edge { self.mapping[i] = -1; }
                line.push('/');
            }
        }
        self.prev_state = State::Collapsing;
        if self.mapping_correct() { self.state = State::Padding; }
    }
}
