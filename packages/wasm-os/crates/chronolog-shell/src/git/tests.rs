//! Sessions as developers type them. The expected output of each is what real Git 2.53 prints for
//! the same script with the same identity and dates.

use super::diff;
use crate::shell::Shell;
use std::collections::BTreeMap;

struct Ran {
    out: String,
    err: String,
}

fn session(name: &str, script: &str) -> Ran {
    let dir = std::env::temp_dir().join(format!("chronolog-git-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let (work, home) = (dir.join("w"), dir.join("home"));
    std::fs::create_dir_all(&work).unwrap();
    std::fs::create_dir_all(&home).unwrap();
    let mut env = BTreeMap::new();
    for (key, value) in [("GIT_AUTHOR_NAME", "Ada"), ("GIT_AUTHOR_EMAIL", "ada@example.test"), ("GIT_COMMITTER_NAME", "Ada"),
        ("GIT_COMMITTER_EMAIL", "ada@example.test"), ("GIT_AUTHOR_DATE", "1112911993 +0000"), ("GIT_COMMITTER_DATE", "1112911993 +0000")] {
        env.insert(key.to_string(), value.to_string());
    }
    env.insert("HOME".to_string(), home.to_str().unwrap().to_string());
    env.insert("PWD".to_string(), work.to_str().unwrap().to_string());
    env.insert("TMPDIR".to_string(), dir.to_str().unwrap().to_string());
    let mut shell = Shell::new(work.to_str().unwrap().to_string(), env, Vec::new());
    let (mut out, mut err) = (Vec::new(), Vec::new());
    shell.run_script(script, &crate::input::Input::none(), &mut out, &mut err);
    let _ = std::fs::remove_dir_all(&dir);
    Ran { out: String::from_utf8_lossy(&out).into_owned(), err: String::from_utf8_lossy(&err).into_owned() }
}

/// init, status with an untracked folder, commit -qm and -qam, diff, show --stat, branches and a merge graph.
#[test]
fn a_day_of_work_prints_what_git_prints() {
    let script = r##"git init -q -b main . && printf 'hello\n' > README.md && mkdir lib && printf 'export const a = 1;\n' > lib/a.js && git status --short && git add -A && git status --short
git commit -qm 'first' && git log --format='%h %an %s' && git rev-parse HEAD && git ls-files -s && git cat-file -p 'HEAD^{tree}'
printf 'hello\nworld\n' > README.md; git diff; git diff --stat; git status; git commit -qam 'say world'; git show --stat --format=%s HEAD; git log --oneline | wc -l
git switch -qc feature; printf 'export const b = 2;\n' > lib/b.js; git add lib/b.js; git commit -qm 'add b'; git switch -q main; printf 'root\n' > root.txt; git add .; git commit -qm 'add root'; git branch; git merge --no-edit feature && git log --oneline --graph --format='%h %s'
git log --graph --oneline --decorate
git log --graph --stat
"##;
    let ran = session("a_day_of_work_prints_what_git_prints", script);
    assert_eq!(ran.out, r##"?? README.md
?? lib/
A  README.md
A  lib/a.js
312771f Ada first
312771f707c10dcd25427b36b04c9ca8b0130fe9
100644 ce013625030ba8dba906f756967f9e9ca394464a 0	README.md
100644 cc798ff50da9473effe8bdb31c8c120fe42b61e3 0	lib/a.js
100644 blob ce013625030ba8dba906f756967f9e9ca394464a	README.md
040000 tree 05b796a4cc2c3552611de029dba988542482421d	lib
diff --git a/README.md b/README.md
index ce01362..94954ab 100644
--- a/README.md
+++ b/README.md
@@ -1 +1,2 @@
 hello
+world
 README.md | 1 +
 1 file changed, 1 insertion(+)
On branch main
Changes not staged for commit:
  (use "git add <file>..." to update what will be committed)
  (use "git restore <file>..." to discard changes in working directory)
	modified:   README.md

no changes added to commit (use "git add" and/or "git commit -a")
say world

 README.md | 1 +
 1 file changed, 1 insertion(+)
2
  feature
* main
Merge made by the 'ort' strategy.
 lib/b.js | 1 +
 1 file changed, 1 insertion(+)
 create mode 100644 lib/b.js
*   088ade7 Merge branch 'feature'
|\  
| * 6acd829 add b
* | d44bae0 add root
|/  
* 00f93e3 say world
* 312771f first
*   088ade7 (HEAD -> main) Merge branch 'feature'
|\  
| * 6acd829 (feature) add b
* | d44bae0 add root
|/  
* 00f93e3 say world
* 312771f first
*   commit 088ade7588c2360938480e5cbea3b86dcd0cf6c9
|\  Merge: d44bae0 6acd829
| | Author: Ada <ada@example.test>
| | Date:   Thu Apr 7 22:13:13 2005 +0000
| | 
| |     Merge branch 'feature'
| | 
| * commit 6acd829a469378dc9d420d839a9f5a1059b73982
| | Author: Ada <ada@example.test>
| | Date:   Thu Apr 7 22:13:13 2005 +0000
| | 
| |     add b
| | 
| |  lib/b.js | 1 +
| |  1 file changed, 1 insertion(+)
| | 
* | commit d44bae048d13bde8610577fce164deb7b0f7d900
|/  Author: Ada <ada@example.test>
|   Date:   Thu Apr 7 22:13:13 2005 +0000
|   
|       add root
|   
|    root.txt | 1 +
|    1 file changed, 1 insertion(+)
| 
* commit 00f93e38a593fdd5f96345bec283020397be85e9
| Author: Ada <ada@example.test>
| Date:   Thu Apr 7 22:13:13 2005 +0000
| 
|     say world
| 
|  README.md | 1 +
|  1 file changed, 1 insertion(+)
| 
* commit 312771f707c10dcd25427b36b04c9ca8b0130fe9
  Author: Ada <ada@example.test>
  Date:   Thu Apr 7 22:13:13 2005 +0000
  
      first
  
   README.md | 1 +
   lib/a.js  | 1 +
   2 files changed, 2 insertions(+)
"##, "{}", ran.err);
}

/// -C, -c, GIT_AUTHOR_* and GIT_COMMITTER_* in every date form, -m twice, amend.
#[test]
fn grouped_quiet_and_global_options_and_identity_give_gits_ids() {
    let script = r##"git init -q -b main; git init -q; printf 'a\n' > a; git add -- a; git commit -qm 'subject line' -m 'body one'; git log; git log --format='%s|%b|'; git commit --amend -qm other; git rev-parse HEAD
git -c user.name=Zed -C . commit -q --allow-empty -m e; git log -1 --format='%an %cn'
GIT_AUTHOR_NAME=Q GIT_COMMITTER_NAME=R GIT_COMMITTER_DATE='2020-01-02T03:04:05+0130' GIT_AUTHOR_DATE='Thu, 7 Apr 2005 22:13:13 +0200' git commit -q --allow-empty -m d; git cat-file -p HEAD; git rev-parse HEAD
printf 'b\n' >> a; git commit -am two; git commit -m none; echo $?; git commit --amend --no-edit; git log --oneline
mkdir sub; git -C sub rev-parse --show-prefix; git -C sub log --oneline -n1 -- ../a
"##;
    let ran = session("grouped_quiet_and_global_options_and_identity_give_gits_ids", script);
    assert_eq!(ran.out, r##"commit b9ee174790add3a817649e9bfb94a7402ad23a7c
Author: Ada <ada@example.test>
Date:   Thu Apr 7 22:13:13 2005 +0000

    subject line
    
    body one
subject line|body one
|
ce1e4199a776f3ff2a5e130de1e5b60e9233f191
Ada Ada
tree aaff74984cccd156a469afa7d9ab10e4777beb24
parent c79c2c7c843877345a7fba4b20ae45c04d368cc7
author Q <ada@example.test> 1112904793 +0200
committer R <ada@example.test> 1577928845 +0130

d
c7e60cacb67ca889e8f4eea5f03b4574a183aeb7
[main ea637d6] two
 1 file changed, 1 insertion(+)
On branch main
nothing to commit, working tree clean
1
[main ea637d6] two
 Date: Thu Apr 7 22:13:13 2005 +0000
 1 file changed, 1 insertion(+)
ea637d6 two
c7e60ca d
c79c2c7 e
ce1e419 other
sub/
ea637d6 two
"##, "{}", ran.err);
}

/// Index lines, --stat, --numstat, --name-only, --name-status, --cached, renames, binary files and paths.
#[test]
fn diff_and_log_take_their_forms() {
    let script = r##"git init -q -b main; printf 'int main() {\n  return 0;\n}\n' > m.c; printf 'x\n' > x; git add .; git commit -qm base
printf 'int helper() {\n  return 1;\n}\n\nint main() {\n  return 0;\n}\n' > m.c; git diff; printf 'int main() {\n  int a = 1;\n  int b = 2;\n  int c = 3;\n  int d = 4;\n  return 0;\n}\n' > m.c; git diff; git commit -qam grow
sed -i 's/d = 4/d = 5/' m.c; git diff; git diff -U1; printf 'no newline' > x; git diff x; git status -s
git add -A; git commit -qm edit; printf '\000\001' > bin; git add bin; git diff --cached; git diff --cached --stat; git commit -qm bin; git show --stat --oneline
mkdir -p deep/er; cd deep/er; printf 'z\n' > z; git status --short; git status; git add z; git status --short; git diff --cached --name-only; git ls-files; cd ../..; git commit -qm deep
git mv deep/er/z deep/z2; git status --short; git commit -m move
git show --name-status --format='%an|%ae|%at|%ad|%aI' HEAD; git log --date=iso -1
git rm -q x; git commit -qm rmx; git log --oneline --follow -- deep/z2; git log --name-status --oneline -3; git log --numstat --format=%s -2; git diff HEAD~2 HEAD --numstat
git diff --quiet HEAD~1; echo $?; git diff --exit-code >/dev/null; echo $?
"##;
    let ran = session("diff_and_log_take_their_forms", script);
    assert_eq!(ran.out, r##"diff --git a/m.c b/m.c
index 4cce7f6..63f19d1 100644
--- a/m.c
+++ b/m.c
@@ -1,3 +1,7 @@
+int helper() {
+  return 1;
+}
+
 int main() {
   return 0;
 }
diff --git a/m.c b/m.c
index 4cce7f6..b6612a6 100644
--- a/m.c
+++ b/m.c
@@ -1,3 +1,7 @@
 int main() {
+  int a = 1;
+  int b = 2;
+  int c = 3;
+  int d = 4;
   return 0;
 }
diff --git a/m.c b/m.c
index b6612a6..24d6c9a 100644
--- a/m.c
+++ b/m.c
@@ -2,6 +2,6 @@ int main() {
   int a = 1;
   int b = 2;
   int c = 3;
-  int d = 4;
+  int d = 5;
   return 0;
 }
diff --git a/m.c b/m.c
index b6612a6..24d6c9a 100644
--- a/m.c
+++ b/m.c
@@ -4,3 +4,3 @@ int main() {
   int c = 3;
-  int d = 4;
+  int d = 5;
   return 0;
diff --git a/x b/x
index 587be6b..20cbb4d 100644
--- a/x
+++ b/x
@@ -1 +1 @@
-x
+no newline
\ No newline at end of file
 M m.c
 M x
diff --git a/bin b/bin
new file mode 100644
index 0000000..bdc955b
Binary files /dev/null and b/bin differ
 bin | Bin 0 -> 2 bytes
 1 file changed, 0 insertions(+), 0 deletions(-)
9179c86 bin
 bin | Bin 0 -> 2 bytes
 1 file changed, 0 insertions(+), 0 deletions(-)
?? ../
On branch main
Untracked files:
  (use "git add <file>..." to include in what will be committed)
	../

nothing added to commit but untracked files present (use "git add" to track)
A  z
deep/er/z
z
R  deep/er/z -> deep/z2
[main d45e753] move
 1 file changed, 0 insertions(+), 0 deletions(-)
 rename deep/{er/z => z2} (100%)
Ada|ada@example.test|1112911993|Thu Apr 7 22:13:13 2005 +0000|2005-04-07T22:13:13Z

R100	deep/er/z	deep/z2
commit d45e753dc454c54b9fbfffda2d0c495ce92c7d4a
Author: Ada <ada@example.test>
Date:   2005-04-07 22:13:13 +0000

    move
d45e753 move
df8625d deep
ad74d14 rmx
D	x
d45e753 move
R100	deep/er/z	deep/z2
df8625d deep
A	deep/er/z
rmx

0	1	x
move

0	0	deep/{er/z => z2}
0	0	deep/{er/z => z2}
0	1	x
1
0
"##, "{}", ran.err);
}

/// The nearest interrupted merge: status, the combined diff, a refused commit, --abort and a resolution.
#[test]
fn a_conflicting_merge_shows_its_markers_and_abort_puts_the_files_back() {
    let script = r##"git init -q -b main; printf 'hello\n' > README.md; git add .; git commit -qm first
git switch -qc clash; printf 'hello\nmoon\n' > README.md; git commit -qam moon; git switch -q main; printf 'hello\nsun\n' > README.md; git commit -qam sun
git merge clash; echo "rc=$?"; git status --short; cat README.md; git status; git diff; git diff --stat; git commit -m nope 2>/dev/null; echo "rc=$?"
git merge --abort; git status --short; cat README.md
git merge clash >/dev/null; printf 'hello\nsun and moon\n' > README.md; git add README.md; git status; git commit -qm 'merge clash'; git rev-parse HEAD; git log --format='%h %p %s' -3; git diff HEAD~1 --name-status
"##;
    let ran = session("a_conflicting_merge_shows_its_markers_and_abort_puts_the_files_back", script);
    assert_eq!(ran.out, r##"Auto-merging README.md
CONFLICT (content): Merge conflict in README.md
Automatic merge failed; fix conflicts and then commit the result.
rc=1
UU README.md
hello
<<<<<<< HEAD
sun
=======
moon
>>>>>>> clash
On branch main
You have unmerged paths.
  (fix conflicts and run "git commit")
  (use "git merge --abort" to abort the merge)

Unmerged paths:
  (use "git add <file>..." to mark resolution)
	both modified:   README.md

no changes added to commit (use "git add" and/or "git commit -a")
diff --cc README.md
index 463f7a5,5762d62..0000000
--- a/README.md
+++ b/README.md
@@@ -1,2 -1,2 +1,6 @@@
  hello
++<<<<<<< HEAD
 +sun
++=======
+ moon
++>>>>>>> clash
 README.md | Unmerged
 README.md | 4 ++++
 1 file changed, 4 insertions(+)
U	README.md
rc=128
hello
sun
On branch main
All conflicts fixed but you are still merging.
  (use "git commit" to conclude merge)

Changes to be committed:
	modified:   README.md

904deba42437a49f34b0649a7ba032d35045506c
904deba bfd66d5 ea1d2bb merge clash
bfd66d5 c6b788f sun
ea1d2bb c6b788f moon
M	README.md
"##, "{}", ran.err);
}

/// rebase stops at a conflict; --abort restores the branch and files; --continue finishes; --onto moves one commit.
#[test]
fn a_conflicting_rebase_aborts_to_the_branch_it_left_or_continues() {
    let script = r##"git init -q -b main; printf 'a\nb\nc\n' > f; git add .; git commit -qm base
git switch -qc side; printf 'a\nB-side\nc\n' > f; git commit -qam side1; printf 's\n' > s; git add s; git commit -qm side2
git switch -q main; printf 'a\nB-main\nc\n' > f; git commit -qam main1
git rebase main side >/dev/null 2>&1; echo "rc=$?"; git status; git status --short; cat f; git rebase --abort; echo "rc=$?"; git branch; cat f; git status --short; git log --oneline
git rebase main >/dev/null 2>&1; echo "rc=$?"; git branch; git rebase --continue >/dev/null 2>&1; echo "rc=$?"; printf 'a\nB-both\nc\n' > f; git add f; git rebase --continue; echo "rc=$?"; git log --oneline; git branch; cat f s
git switch -qc extra; printf 'e1\n' > e1; git add e1; git commit -qm e1; printf 'e2\n' > e2; git add e2; git commit -qm e2; git rebase -q --onto main HEAD~1; git log --oneline; ls; git rebase main; git merge-base main extra
"##;
    let ran = session("a_conflicting_rebase_aborts_to_the_branch_it_left_or_continues", script);
    assert_eq!(ran.out, r##"rc=1
interactive rebase in progress; onto be1adc1
Last command done (1 command done):
   pick ef9b8c8 # side1
Next command to do (1 remaining command):
   pick ef57fdd # side2
  (use "git rebase --edit-todo" to view and edit)
You are currently rebasing branch 'side' on 'be1adc1'.
  (fix conflicts and then run "git rebase --continue")
  (use "git rebase --skip" to skip this patch)
  (use "git rebase --abort" to check out the original branch)

Unmerged paths:
  (use "git restore --staged <file>..." to unstage)
  (use "git add <file>..." to mark resolution)
	both modified:   f

no changes added to commit (use "git add" and/or "git commit -a")
UU f
a
<<<<<<< HEAD
B-main
=======
B-side
>>>>>>> ef9b8c8 (side1)
c
rc=0
  main
* side
a
B-side
c
ef57fdd side2
ef9b8c8 side1
19720f9 base
rc=1
* (no branch, rebasing side)
  main
  side
rc=1
[detached HEAD 65b57b9] side1
 1 file changed, 1 insertion(+), 1 deletion(-)
rc=0
49c872e side2
65b57b9 side1
be1adc1 main1
19720f9 base
  main
* side
a
B-both
c
s
8ae98f5 e2
be1adc1 main1
19720f9 base
e2
f
Current branch extra is up to date.
be1adc1d1aaa5a3e76a9baea919539540b61e25a
"##, "{}", ran.err);
}

/// Picks and reverts with the ids Git gives, and the nearest conflicting one.
#[test]
fn cherry_pick_and_revert_commit_or_leave_a_conflict_to_abort() {
    let script = r##"git init -q -b main; printf 'a\nb\nc\n' > f; git add .; git commit -qm base
git switch -qc side; printf 'a\nB-side\nc\n' > f; git commit -qam side1; printf 's\n' > s; git add s; git commit -qm side2
git switch -q main; git cherry-pick side; git log --oneline; printf 'a\nB-main\nc\n' > f; git commit -qam main1
git cherry-pick side~1 >/dev/null 2>&1; echo "rc=$?"; git status; git status --short; git cherry-pick --abort; git status --short; cat f; git log --oneline
git revert --no-edit HEAD; git log -1 --format=%B; cat f; git revert -q HEAD 2>/dev/null; echo "rc=$?"; git revert --no-edit HEAD >/dev/null; git log --format=%s -1
git cherry-pick side~1 >/dev/null 2>&1; printf 'a\nresolved\nc\n' > f; git add f; git cherry-pick --continue >/dev/null; git log --format='%an %s' -1; cat f; git status --short
"##;
    let ran = session("cherry_pick_and_revert_commit_or_leave_a_conflict_to_abort", script);
    assert_eq!(ran.out, r##"[main 092ce61] side2
 Date: Thu Apr 7 22:13:13 2005 +0000
 1 file changed, 1 insertion(+)
 create mode 100644 s
092ce61 side2
19720f9 base
rc=1
On branch main
You are currently cherry-picking commit ef9b8c8.
  (fix conflicts and run "git cherry-pick --continue")
  (use "git cherry-pick --skip" to skip this patch)
  (use "git cherry-pick --abort" to cancel the cherry-pick operation)

Unmerged paths:
  (use "git add <file>..." to mark resolution)
	both modified:   f

no changes added to commit (use "git add" and/or "git commit -a")
UU f
a
B-main
c
1c11a3a main1
092ce61 side2
19720f9 base
[main 869e274] Revert "main1"
 Date: Thu Apr 7 22:13:13 2005 +0000
 1 file changed, 1 insertion(+), 1 deletion(-)
Revert "main1"

This reverts commit 1c11a3aacb325b8c0f0ec0552abd22cff6be4f08.

a
b
c
rc=129
Reapply "main1"
Ada side1
a
resolved
c
"##, "{}", ran.err);
}

/// stash -q, list, pop, -u, show, drop, and a pop that conflicts.
#[test]
fn stash_saves_restores_and_keeps_an_entry_that_conflicts() {
    let script = r##"git init -q -b main . && printf 'hello\n' > README.md && mkdir lib && printf 'export const a = 1;\n' > lib/a.js && git add -A && git commit -qm first
printf 'hello\nworld\n' > README.md; git commit -qam 'say world'
printf 'wip\n' >> README.md; git stash -q; git status --short; git stash list; git stash pop -q; git diff --numstat; git checkout -q -- README.md; git status --short; echo clean
printf 'q\n' > q; printf 'more\n' >> README.md; git stash -u -q; git status --short; ls; git stash pop -q 2>/dev/null; git status --short; git clean -fq; git status --short
git stash push -m 'my msg'; git stash list; git stash show -p; git cat-file -p 'stash@{0}'; git stash drop; git stash list; git stash pop 2>/dev/null; echo "rc=$?"
printf 'hello\nstashed\n' > README.md; git stash -q; printf 'hello\nother\n' > README.md; git commit -qam other; git stash pop >/dev/null 2>&1; echo "rc=$?"; git status --short; cat README.md; git stash list
"##;
    let ran = session("stash_saves_restores_and_keeps_an_entry_that_conflicts", script);
    assert_eq!(ran.out, r##"stash@{0}: WIP on main: 00f93e3 say world
1	0	README.md
clean
README.md
lib
 M README.md
?? q
 M README.md
Saved working directory and index state On main: my msg
stash@{0}: On main: my msg
diff --git a/README.md b/README.md
index 94954ab..8b14c4f 100644
--- a/README.md
+++ b/README.md
@@ -1,2 +1,3 @@
 hello
 world
+more
tree ba13b427f705dddabb00c0049e7b7acd2101d956
parent 00f93e38a593fdd5f96345bec283020397be85e9
parent 6f7afac14904c09447e8f6d10c7c7de3f59834b0
author Ada <ada@example.test> 1112911993 +0000
committer Ada <ada@example.test> 1112911993 +0000

On main: my msgDropped refs/stash@{0} (51ded77e7b7912795b5617786cf6e300e3c21177)
rc=1
rc=1
UU README.md
hello
<<<<<<< Updated upstream
other
=======
stashed
>>>>>>> Stashed changes
stash@{0}: WIP on main: 00f93e3 say world
"##, "{}", ran.err);
}

/// merge-base, rev-list, describe, shortlog, reflog, grep, blame and check-ignore.
#[test]
fn history_questions_answer_as_git_does() {
    let script = r##"git init -q -b main . && printf 'hello\n' > README.md && mkdir lib && printf 'export const a = 1;\n' > lib/a.js && git add -A && git commit -qm first
printf 'hello\nworld\n' > README.md; git commit -qam 'say world'
git switch -qc topic main~1; printf 'one\n' > one; git add one; git commit -qm one; printf 'two\n' > two; git add two; git commit -qm two
git merge-base main topic; git merge-base --is-ancestor main topic; echo $?; git rev-list --count HEAD; git rev-list --count main..topic; git rev-list main...topic --left-right --count; git rev-list HEAD | head -2
git tag -a v1 -m 'release one' HEAD~1; git tag light; git describe; git describe --tags; git describe --tags --long v1; git tag; git tag -n; git cat-file -t v1; git cat-file -p v1
git describe --match nothing 2>/dev/null; echo $?
git shortlog -sn HEAD; git shortlog -sne HEAD; git shortlog HEAD
git reflog
git grep -n const; git grep -il HELLO; git grep -c . ; git grep -n o HEAD -- lib; git grep zzz; echo $?
git blame README.md; git blame -s -L 2,+1 README.md main
printf '*.log\nbuild/\n!keep.log\n' > .gitignore; touch x.log keep.log; mkdir build; touch build/o; git status --short; git status --short --ignored; git check-ignore x.log build/o README.md; git check-ignore -v x.log build/o keep.log; git check-ignore keep.log; echo $?; git clean -ndx; git ls-files -o --exclude-standard
git log --oneline --all -n 3; git log --reverse --format='%s (%an, %ad)' --date=short; git log -n 2 --pretty=format:'%h|%p|%s'; echo; git log -1 --pretty=fuller; git log --author=Ada --grep=two --oneline; git log --oneline main -- README.md
"##;
    let ran = session("history_questions_answer_as_git_does", script);
    assert_eq!(ran.out, r##"312771f707c10dcd25427b36b04c9ca8b0130fe9
1
3
2
1	2
e985e77eaec0f680d9c66d1b4a4d56b079842b32
5c45d60d391f4cc71bd03f8d6911a63f38819596
v1-1-ge985e77
light
v1-0-g5c45d60
light
v1
light           two
v1              release one
tag
object 5c45d60d391f4cc71bd03f8d6911a63f38819596
type commit
tag v1
tagger Ada <ada@example.test> 1112911993 +0000

release one
128
     3	Ada
     3	Ada <ada@example.test>
Ada (3):
      first
      one
      two

e985e77 HEAD@{0}: commit: two
5c45d60 HEAD@{1}: commit: one
312771f HEAD@{2}: checkout: moving from main to topic
00f93e3 HEAD@{3}: commit: say world
312771f HEAD@{4}: commit (initial): first
lib/a.js:1:export const a = 1;
README.md
README.md:1
lib/a.js:1
one:1
two:1
HEAD:lib/a.js:1:export const a = 1;
1
^312771f (Ada 2005-04-07 22:13:13 +0000 1) hello
00f93e38 2) world
?? .gitignore
?? keep.log
?? .gitignore
?? keep.log
!! build/
!! x.log
x.log
build/o
.gitignore:1:*.log	x.log
.gitignore:2:build/	build/o
.gitignore:3:!keep.log	keep.log
1
Would remove .gitignore
Would remove build/
Would remove keep.log
Would remove x.log
.gitignore
keep.log
00f93e3 say world
e985e77 two
5c45d60 one
first (Ada, 2005-04-07)
one (Ada, 2005-04-07)
two (Ada, 2005-04-07)
e985e77|5c45d60|two
5c45d60|312771f|one
commit e985e77eaec0f680d9c66d1b4a4d56b079842b32
Author:     Ada <ada@example.test>
AuthorDate: Thu Apr 7 22:13:13 2005 +0000
Commit:     Ada <ada@example.test>
CommitDate: Thu Apr 7 22:13:13 2005 +0000

    two
e985e77 two
00f93e3 say world
312771f first
"##, "{}", ran.err);
}

/// The mail round trip, to stdout and to files, with the commit ids Git gives.
#[test]
fn format_patch_output_applies_with_am_and_apply() {
    let script = r##"git init -q -b main . && printf 'hello\n' > README.md && mkdir lib && printf 'export const a = 1;\n' > lib/a.js && git add -A && git commit -qm first
printf 'hello\nworld\n' > README.md; git commit -qam 'say world'
git switch -qc topic; printf 'one\n' > one; git add one; git commit -qm 'add one' -m 'with a body'; printf 'two\n' >> README.md; git commit -qam 'say two'
git format-patch -1 --stdout topic | sed 's/^2\.[0-9].*$/VERSION/'
git format-patch main; git switch -qc replay main; git am 0001-add-one.patch 0002-say-two.patch; git log --format='%h %an %s%n%b'; cat README.md one
git reset -q --hard main; git format-patch -1 --stdout topic > t.patch; git apply --check t.patch; echo $?; git apply t.patch; git status --short
git am 0001-add-one.patch >/dev/null 2>&1; git am 0001-add-one.patch >/dev/null 2>&1; echo $?; git am --abort; git log --oneline; git status --short
"##;
    let ran = session("format_patch_output_applies_with_am_and_apply", script);
    assert_eq!(ran.out, r##"From bcd0edd7a42304d78171e150e1f1de180471874b Mon Sep 17 00:00:00 2001
From: Ada <ada@example.test>
Date: Thu, 7 Apr 2005 22:13:13 +0000
Subject: [PATCH] say two

---
 README.md | 1 +
 1 file changed, 1 insertion(+)

diff --git a/README.md b/README.md
index 94954ab..63e9d50 100644
--- a/README.md
+++ b/README.md
@@ -1,2 +1,3 @@
 hello
 world
+two
-- 
VERSION

0001-add-one.patch
0002-say-two.patch
Applying: add one
Applying: say two
bcd0edd Ada say two

c854f0e Ada add one
with a body

00f93e3 Ada say world

312771f Ada first

hello
world
two
one
0
 M README.md
?? 0001-add-one.patch
?? 0002-say-two.patch
?? t.patch
128
c854f0e add one
00f93e3 say world
312771f first
 M README.md
?? 0001-add-one.patch
?? 0002-say-two.patch
?? t.patch
"##, "{}", ran.err);
}

/// start, good, bad, run and reset.
#[test]
fn bisect_finds_the_first_bad_commit_by_hand_and_by_command() {
    let script = r##"git init -q -b main; for n in 1 2 3 4 5 6 7; do echo $n > n; git add n; git commit -qm "c$n"; done
git bisect start HEAD HEAD~6; git bisect good; git bisect bad; cat n; git bisect reset -q 2>/dev/null; echo $?; git bisect reset >/dev/null 2>&1; git branch --show-current
git bisect start >/dev/null; git bisect bad >/dev/null; git bisect good HEAD~6 >/dev/null; git bisect run sh -c 'test $(cat n) -lt 6' 2>/dev/null | grep 'first bad\|^    c'; git bisect reset >/dev/null 2>&1; cat n
"##;
    let ran = session("bisect_finds_the_first_bad_commit_by_hand_and_by_command", script);
    assert_eq!(ran.out, r##"Bisecting: 2 revisions left to test after this (roughly 2 steps)
[b2babb510320027d368a6ce97a21bcb89bf70d98] c4
Bisecting: 0 revisions left to test after this (roughly 1 step)
[71a3a0df97a032e66013dcc5e38b3ad4ec51e916] c6
Bisecting: 0 revisions left to test after this (roughly 0 steps)
[4a64ece2b0627f5cd538fa1fc2329c1dddc7a49d] c5
5
1
main
71a3a0df97a032e66013dcc5e38b3ad4ec51e916 is the first bad commit
    c6
bisect found first bad commit
7
"##, "{}", ran.err);
}

/// clone, status against the upstream, push to a new branch, a rejected push and a pull that merges.
#[test]
fn a_local_clone_pushes_and_pulls() {
    let script = r##"git init -q -b main; printf 'a\n' > a; git add a; git commit -qm one
cd .. && git clone -q w cl && cd cl && git log --format=%s -1 && git remote && git branch -a && git status && printf 'x\n' > n && git add n && git commit -qm n && git status && git status -sb && git push -q origin HEAD:refs/heads/from-clone; echo $?
cd ../w; git log --format=%s -1 from-clone; printf 'b\n' > b; git add b; git commit -qm two; cd ../cl; git push -q origin main 2>/dev/null; echo "rejected=$?"; git pull -q --no-rebase; git clone -q "" none 2>/dev/null; echo $?; git add "" 2>/dev/null; echo $?; ls; git log --format='%p' -1 | wc -w; git log --format='%s' HEAD^2; ls; git push -q origin main 2>/dev/null; echo $?
"##;
    let ran = session("a_local_clone_pushes_and_pulls", script);
    assert_eq!(ran.out, r##"one
origin
* main
  remotes/origin/HEAD -> origin/main
  remotes/origin/main
On branch main
Your branch is up to date with 'origin/main'.

nothing to commit, working tree clean
On branch main
Your branch is ahead of 'origin/main' by 1 commit.
  (use "git push" to publish your local commits)

nothing to commit, working tree clean
## main...origin/main [ahead 1]
0
n
rejected=1
128
128
a
b
n
2
two
one
a
b
n
1
"##, "{}", ran.err);
}

/// checkout, switch, restore, reset and rm over local changes.
#[test]
fn switching_refuses_to_lose_a_change_and_keeps_the_others() {
    let script = r##"git init -q -b main . && printf 'hello\n' > README.md && mkdir lib && printf 'export const a = 1;\n' > lib/a.js && git add -A && git commit -qm first
printf 'hello\nworld\n' > README.md; git commit -qam 'say world'
git switch -qc side HEAD~1; git switch -q x 2>/dev/null; echo $?; printf 'dirty\n' > README.md; git switch main 2>/dev/null; echo $?; git checkout main 2>/dev/null; echo $?; git branch --show-current; cat README.md
git restore README.md; git switch -q -; git branch --show-current; printf 'l\n' >> lib/a.js; git switch side; git status --short; git restore --staged --worktree lib/a.js; git switch -q main
git checkout -q --detach HEAD~1; git status; git branch; git switch -q main
git branch -m side other; git branch; git branch -d other; git branch -v
git reset -q --hard HEAD~1 -- README.md 2>/dev/null; echo $?; git reset -q HEAD~1 -- README.md; git status --short; git reset -q; git status --short; git reset --soft HEAD~1; git status --short; git reset --hard
printf 'x\n' > newf; git add newf; git rm newf 2>/dev/null; echo $?; git rm --cached newf; git rm -r -q lib; git status --short; git checkout HEAD -- lib; git status --short
git rm lib 2>/dev/null; echo $?; git add missing 2>/dev/null; echo $?; git checkout nothere 2>/dev/null; echo $?
git config user.name Cy; git config user.name; git config --global user.email g@x.test; git config --get user.email; git config --get nope.key; echo $?
"##;
    let ran = session("switching_refuses_to_lose_a_change_and_keeps_the_others", script);
    assert_eq!(ran.out, r##"128
1
1
side
dirty
main
M	lib/a.js
 M lib/a.js
HEAD detached at 312771f
nothing to commit, working tree clean
* (HEAD detached at 312771f)
  main
  side
* main
  other
Deleted branch other (was 312771f).
* main 00f93e3 say world
128
MM README.md
M  README.md
HEAD is now at 312771f first
1
rm 'newf'
D  lib/a.js
?? newf
?? newf
128
128
1
Cy
g@x.test
1
"##, "{}", ran.err);
}

/// ls-tree from the top and from a folder, symbolic-ref read and set, and what each refuses.
#[test]
fn ls_tree_and_symbolic_ref_read_and_move_head() {
    let script = r##"git init -q -b main . && printf 'hello\n' > README.md && mkdir lib && printf 'export const a = 1;\n' > lib/a.js && git add -A && git commit -qm first
printf 'hello\nworld\n' > README.md; git commit -qam 'say world'
git symbolic-ref HEAD; git symbolic-ref --short HEAD; git ls-tree HEAD; git ls-tree -r HEAD; git ls-tree -r --name-only HEAD; git ls-tree -r -t HEAD; git ls-tree -d HEAD; git ls-tree HEAD lib; git ls-tree HEAD lib/; git ls-tree HEAD README.md lib/a.js; git ls-tree HEAD:lib; git ls-tree nothing; echo $?
cd lib; git ls-tree HEAD; git ls-tree --name-only HEAD a.js; git ls-tree --full-tree --name-only HEAD; git ls-tree --full-name --name-only HEAD; cd ..
git tag -a t -m t; git ls-tree --name-only t
git symbolic-ref HEAD refs/heads/other; git symbolic-ref HEAD; git branch; git symbolic-ref HEAD refs/heads/main; git checkout -q --detach; git symbolic-ref HEAD; echo $?; git symbolic-ref -q HEAD; echo $?; git symbolic-ref HEAD bad 2>/dev/null; echo $?; git symbolic-ref refs/heads/main; echo $?
"##;
    let ran = session("ls_tree_and_symbolic_ref_read_and_move_head", script);
    assert_eq!(ran.out, r##"refs/heads/main
main
100644 blob 94954abda49de8615a048f8d2e64b5de848e27a1	README.md
040000 tree 05b796a4cc2c3552611de029dba988542482421d	lib
100644 blob 94954abda49de8615a048f8d2e64b5de848e27a1	README.md
100644 blob cc798ff50da9473effe8bdb31c8c120fe42b61e3	lib/a.js
README.md
lib/a.js
100644 blob 94954abda49de8615a048f8d2e64b5de848e27a1	README.md
040000 tree 05b796a4cc2c3552611de029dba988542482421d	lib
100644 blob cc798ff50da9473effe8bdb31c8c120fe42b61e3	lib/a.js
040000 tree 05b796a4cc2c3552611de029dba988542482421d	lib
040000 tree 05b796a4cc2c3552611de029dba988542482421d	lib
100644 blob cc798ff50da9473effe8bdb31c8c120fe42b61e3	lib/a.js
100644 blob 94954abda49de8615a048f8d2e64b5de848e27a1	README.md
100644 blob cc798ff50da9473effe8bdb31c8c120fe42b61e3	lib/a.js
100644 blob cc798ff50da9473effe8bdb31c8c120fe42b61e3	a.js
128
100644 blob cc798ff50da9473effe8bdb31c8c120fe42b61e3	a.js
a.js
README.md
lib
lib/a.js
README.md
lib
refs/heads/other
  main
128
1
128
128
"##, "{}", ran.err);
}

/// chronolog-source/v3 names a folder by the content list's root alone.
#[test]
fn a_commit_names_its_tree_by_a_content_list_and_carries_no_tree_hash() {
    let ran = session("treeref", "git init -q -b main; mkdir d; printf 'a\n' > d/a; git add d; git commit -qm one
grep -o '\"treeRef\":\"cas:sha256-' .git/chronolog.json; grep -c treeHash .git/chronolog.json; git ls-tree -r --name-only HEAD");
    assert_eq!(ran.out, "\"treeRef\":\"cas:sha256-
0
d/a
", "{}", ran.err);
}

/// Build scripts ask for the version before anything else, repository or not.
#[test]
fn the_version_is_told_outside_a_repository_and_another_word_is_refused() {
    let ran = session("version", "git --version; echo $?; git version; echo $?; git versions; echo $?");
    assert_eq!(ran.out, "git version 2.47.0.chronolog\n0\ngit version 2.47.0.chronolog\n0\n1\n", "{}", ran.err);
    assert!(ran.err.contains("'versions' is not a command this built-in git supports"), "{}", ran.err);
}

/// Every command reads its options the same way: one it does not know ends it before it acts.
#[test]
fn an_option_that_is_not_supported_is_refused_and_nothing_happens() {
    let ran = session("unsupported", "git init -q -b main; printf 'a\n' > a; git add a; git commit -qm one; printf 'b\n' > a; printf 'n\n' > n
git commit -a --fixup=HEAD; echo $?; git add --patch; echo $?; git reset --hard --recurse-submodules; echo $?; git clean -fi; echo $?; git rebase -i HEAD~1; echo $?; git revert -q HEAD; echo $?
git submodule add ../wt; echo $?; git status --short; git log --format=%s; cat a");
    assert_eq!(ran.out, "129\n129\n129\n129\n129\n129\n1\n M a\n?? n\none\nb\n", "{}", ran.err);
    for said in ["unknown option `fixup'", "unknown option `patch'", "unknown option `recurse-submodules'", "unknown switch `i'", "unknown switch `q'", "does not support it", "'submodule' is not a command this built-in git supports"] {
        assert!(ran.err.contains(said), "{said}: {}", ran.err);
    }
}

#[test]
fn a_patch_of_repeated_lines_applies_both_ways_without_a_final_newline() {
    let (old, new) = ("one\none\nthree", "one\nthree\none\n");
    let mut text = b"--- a/f\n+++ b/f\n".to_vec();
    diff::hunks(old.as_bytes(), new.as_bytes(), 3, &mut text);
    let patch = diffy::Patch::from_str(std::str::from_utf8(&text).unwrap()).unwrap();
    assert_eq!(diffy::apply(old, &patch).unwrap(), new);
    assert_eq!(diffy::apply(new, &patch.reverse()).unwrap(), old);
}

/// A healthy repository says nothing; a damaged one what real Git says of the same damage, with
/// its statuses. An object is in `.git/cas` under the name a native build gives it.
#[test]
fn fsck_names_what_is_missing_damaged_or_left_over() {
    let script = r##"git init -q -b main . && git fsck; echo $?
printf 'hello\n' > README.md && mkdir lib && printf 'export const a = 1;\n' > lib/a.js && git add -A && git commit -qm first && printf 'hello\nworld\n' > README.md && git commit -qam second
git fsck; echo $?
old=.git/cas/f572d396fae9206628714fb2ce00f72e94f2258f000000000000000000000000
used=.git/cas/a66eb63a9887764ff0955a62fca8e1e0465a9558000000000000000000000000
first=$(git rev-parse HEAD~1)
echo '-- a blob of an old commit'
cp -r . ../c1; cd ../c1; rm $old; git fsck; echo $?
echo '-- the same, where the commit is one of a source topic whose files stayed there'
sed -i "s/^{/{\"partial\":[\"$first\"],/" .git/chronolog.json; git fsck; echo $?; cd ../w
echo '-- a damaged blob'
cp -r . ../c2; cd ../c2; printf 'evil\n' > $used; git fsck; echo $?; cd ../w
echo '-- a folder'
cp -r . ../c3; cd ../c3; rm $(grep -l '\["a.js"' .git/cas/*); git fsck; echo $?; cd ../w
echo '-- a commit'
cp -r . ../c4; cd ../c4; sed -i "s/\"$first\":{[^}]*},//; s/,\"$first\":{[^}]*}//" .git/chronolog.json; git fsck; echo $?; cd ../w
echo '-- a ref'
cp -r . ../c5; cd ../c5; sed -i 's/"branches":{/"branches":{"refs\/heads\/broken":"1111111111111111111111111111111111111111",/' .git/chronolog.json; git fsck; echo $?; cd ../w
echo '-- a tag'
cp -r . ../c6; cd ../c6; git tag -a v1 -m 'release one'; sed -i 's/release one/release two/' .git/chronolog.json; git fsck; echo $?; cd ../w
echo '-- left over'
printf 'x\n' > x; git add x; git commit -qm third; git reset -q --hard HEAD~1; git fsck; echo $?; git fsck --no-reflogs; git fsck --no-reflogs --no-dangling
printf 'wip\n' >> README.md; git stash -q; git fsck; git stash drop -q; git fsck; echo $?
git fsck --lost-found 2>/dev/null; echo $?
"##;
    let ran = session("fsck_names_what_is_missing_damaged_or_left_over", script);
    assert_eq!(ran.out, r##"0
0
-- a blob of an old commit
broken link from    tree 7734813db2333dd8b637ef50ab18e69a092513ea
              to    blob ce013625030ba8dba906f756967f9e9ca394464a
missing blob ce013625030ba8dba906f756967f9e9ca394464a
2
-- the same, where the commit is one of a source topic whose files stayed there
0
-- a damaged blob
missing blob cc798ff50da9473effe8bdb31c8c120fe42b61e3
3
-- a folder
broken link from    tree 26d6c0fbcc34a4d9aabb9e95a39bbc260292af34
              to    tree 05b796a4cc2c3552611de029dba988542482421d
missing tree 05b796a4cc2c3552611de029dba988542482421d
2
-- a commit
broken link from  commit 32faae5380578c0c97a3d1ab933f8aeaee3f7ffd
              to  commit 312771f707c10dcd25427b36b04c9ca8b0130fe9
missing commit 312771f707c10dcd25427b36b04c9ca8b0130fe9
2
-- a ref
2
-- a tag
missing tag 146d146d0c8a25910746ea4fb2f83adf7668c628
3
-- left over
0
dangling commit 6ed1d0ba9e15a27d0a3754936822b37e519940a4
dangling commit aa868b8c566e5267a789cfe2723730e920b6e609
0
129
"##, "{}", ran.err);
    assert_eq!(ran.err, "notice: No default references\n\
        error: 53c74cd6c8f3911ae716f60f9b79f575aab0e975: hash-path mismatch, found at: .git/cas/a66eb63a9887764ff0955a62fca8e1e0465a9558000000000000000000000000\n\
        error: HEAD: invalid reflog entry 312771f707c10dcd25427b36b04c9ca8b0130fe9\n\
        error: refs/heads/broken: invalid sha1 pointer 1111111111111111111111111111111111111111\n\
        error: 0918a95c11ec002282557ea4bf514444d7bfb3f6: hash-path mismatch, found at: .git/chronolog.json\n");
}

/// Linked working trees share branches and commits and have their own HEAD and index, laid out as
/// real Git lays them out.
#[test]
fn linked_worktrees_work_as_gits_do() {
    let script = r##"git init -q -b main . && printf 'hello\n' > a && git add a && git commit -qm first && git branch topic
git worktree add ../w1 topic; git worktree add ../w2; git worktree add -b nb ../w3 main; git worktree add ../w4 HEAD
B=$(dirname "$PWD")
git worktree list | sed "s,$B,B,g"
git worktree list --porcelain | sed "s,$B,B,g" | tail -n 9
cat ../w1/.git .git/worktrees/w1/HEAD .git/worktrees/w1/commondir .git/worktrees/w1/gitdir | sed "s,$B,B,g"
cd ../w1; git status; printf 'more\n' >> a; git commit -qam 'from w1'; git log --format=%s; git rev-parse --git-dir --git-common-dir --show-toplevel | sed "s,$B,B,g"; git branch; cd ../w
cat a; git log --format=%s -1 topic; git status --short; git branch
git clone -q ../w1 ../cl && git -C ../cl log --format=%s && git -C ../cl branch
git checkout topic 2>&1 | sed "s,$B,B,g"; git switch -C w2 2>&1 | sed "s,$B,B,g"; git branch -D topic 2>&1 | sed "s,$B,B,g"
git worktree add ../x main 2>&1 | sed "s,$B,B,g"; git worktree add ../x topic 2>&1 | sed "s,$B,B,g"
git worktree add -b topic ../x 2>&1; git worktree add ../x nosuch 2>&1; git worktree add ../w1 nb 2>&1
printf 'dirty\n' >> ../w1/a; git worktree remove ../w1 2>&1; echo $?; git worktree remove --force ../w1; echo $?; test -e ../w1 || echo gone
touch ../w2/new; git worktree remove w2 2>&1; echo $?; rm ../w2/new; git worktree remove w2; echo $?
rm -rf ../w3; git worktree list | sed "s,$B,B,g"; git worktree list --porcelain | sed "s,$B,B,g" | grep prunable; git worktree prune -v 2>&1; ls .git/worktrees
git worktree remove . 2>&1; git worktree remove ../nothing 2>&1; echo $?
git worktree add -q inner; git status --short; git add -A; git ls-files; git clean -fdx; ls inner
mkdir sub; cd sub; git rev-parse --git-common-dir; cd ..; rmdir sub
cd ../w4; printf 'staged\n' > s; git add s; git worktree list | sed "s,$B,B,g" | head -n 1; cd ../w
git fsck; echo $?; rm .git/cas/bb9d9839e06f1d695ddaf22028485d249d1883e3000000000000000000000000; git fsck; echo $?
"##;
    let ran = session("linked_worktrees_work_as_gits_do", script);
    assert_eq!(ran.err, "Preparing worktree (checking out 'topic')\nPreparing worktree (new branch 'w2')\n\
        Preparing worktree (new branch 'nb')\nPreparing worktree (detached HEAD 5466f61)\n");
    assert_eq!(ran.out, r##"HEAD is now at 5466f61 first
HEAD is now at 5466f61 first
HEAD is now at 5466f61 first
HEAD is now at 5466f61 first
B/w  5466f61 [main]
B/w1 5466f61 [topic]
B/w2 5466f61 [w2]
B/w3 5466f61 [nb]
B/w4 5466f61 (detached HEAD)

worktree B/w3
HEAD 5466f61ba048fc0acb3c669d21e0c5ffa9c122cc
branch refs/heads/nb

worktree B/w4
HEAD 5466f61ba048fc0acb3c669d21e0c5ffa9c122cc
detached

gitdir: B/w/.git/worktrees/w1
ref: refs/heads/topic
../..
B/w1/.git
On branch topic
nothing to commit, working tree clean
from w1
first
B/w/.git/worktrees/w1
B/w/.git
B/w1
+ main
+ nb
* topic
+ w2
hello
from w1
* main
+ nb
+ topic
+ w2
from w1
first
* topic
fatal: 'topic' is already used by worktree at 'B/w1'
fatal: 'w2' is already used by worktree at 'B/w2'
error: cannot delete branch 'topic' used by worktree at 'B/w1'
Preparing worktree (checking out 'main')
fatal: 'main' is already used by worktree at 'B/w'
Preparing worktree (checking out 'topic')
fatal: 'topic' is already used by worktree at 'B/w1'
Preparing worktree (new branch 'topic')
fatal: a branch named 'topic' already exists
fatal: invalid reference: nosuch
Preparing worktree (checking out 'nb')
fatal: '../w1' already exists
fatal: '../w1' contains modified or untracked files, use --force to delete it
128
0
gone
fatal: 'w2' contains modified or untracked files, use --force to delete it
128
0
B/w  5466f61 [main]
B/w3 5466f61 [nb] prunable
B/w4 5466f61 (detached HEAD)
prunable gitdir file points to non-existent location
Removing worktrees/w3: gitdir file points to non-existent location
w4
fatal: '.' is a main working tree
fatal: '../nothing' is not a working tree
128
?? inner/
a
a
../.git
B/w       5466f61 [main]
0
missing blob 19d9cc8584ac2c7dcf57d2680375e80f099dc481
2
"##, "{}", ran.err);
}
