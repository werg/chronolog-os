# The command line: options that take a value take the next argument
sub('src/edge_cli.cc',('''      "--inspect-port",
      "--debug-port",''','''      "--inspect-port",
      "--debug-port",
      "--localstorage-file",
      "--max-http-header-size",
      "--redirect-warnings",
      "--openssl-config",
      "--tls-keylog",
      "--tls-cipher-list",
      "--icu-data-dir",
      "--unhandled-rejections",
      "--watch-kill-signal",
      "--heapsnapshot-signal",
      "--diagnostic-dir",
      "--report-dir",
      "--report-filename",
      "--title",
      "--dns-result-order",'''))

# Every option that Node 24 or its V8 knows is taken, as Node does (V8's are without effect here); any other is an error.
# The list is what `node --expose-internals` (getCLIOptionsInfo) and `node --v8-options` name; to it, what edge_cli.cc names.
V8="""
abort-on-bad-builtin-profile-data abort-on-contradictory-flags abort-on-far-code-range
abort-on-uncaught-exception additive-safe-int-feedback adjust-os-scheduling-parameters
allocation-buffer-parking allocation-site-pretenuring allocation-site-tracking
allow-allocation-in-fast-api-call allow-natives-for-differential-fuzzing allow-natives-syntax
allow-overwriting-for-next-flag allow-unsafe-function-constructor always-osr always-osr-from-maglev
always-sparkplug always-turbofan always-use-string-forwarding-table analyze-environment-liveness arm-arch
asm-wasm-lazy-compilation assert-types async-stack-traces baseline-batch-compilation
baseline-batch-compilation-threshold battery-saver-mode better-code-range-allocation black-allocated-pages
builtin-subclassing builtins-in-stack-traces bytecode-old-age bytecode-old-time cache-prototype-transitions
cet-compatible check-handle-count clear-exceptions-on-js-entry clear-free-memory
clone-object-sidestep-transitions code-comments code-stats compact compact-code-space
compact-code-space-with-stack compact-on-every-full-gc compact-with-stack compilation-cache
concurrent-array-buffer-sweeping concurrent-builtin-generation concurrent-cache-deserialization
concurrent-maglev-high-priority-threads concurrent-maglev-max-threads concurrent-marking
concurrent-marking-high-priority-threads concurrent-marking-max-worker-num concurrent-minor-ms-marking
concurrent-osr concurrent-recompilation concurrent-recompilation-delay concurrent-recompilation-front-running
concurrent-recompilation-queue-length concurrent-sparkplug concurrent-sparkplug-high-priority-threads
concurrent-sparkplug-max-threads concurrent-sweeping concurrent-turbo-tracing concurrent-turbofan-max-threads
conservative-stack-scanning const-tracking-let correctness-fuzzer-suppressions cppgc-random-gc-interval
cppgc-young-generation cppheap-concurrent-marking cppheap-incremental-marking cpu-profiler-sampling-interval
csa-trap-on-node debug-code decommit-pooled-pages default-to-experimental-regexp-engine deopt-every-n-times
detailed-error-stack-trace detailed-line-info detect-ineffective-gcs-near-heap-limit
dict-property-const-tracking direct-handle disable-abortjs disable-optimizing-compilers disable-write-barriers
disallow-code-generation-from-strings dump-allocations-digest-at-alloc dump-builtins-hashes-to-file
dump-wasm-module dump-wasm-module-path efficiency-mode efficiency-mode-delay-turbofan
efficiency-mode-disable-turbofan efficiency-mode-for-tiering-heuristics embedded-src embedded-variant
empty-context-extension-dep enable-32dregs enable-allocation-folding enable-armv7 enable-armv8 enable-avx
enable-avx-vnni enable-avx-vnni-int8 enable-avx2 enable-bmi1 enable-bmi2
enable-enumerated-keyed-access-bytecode enable-etw-by-custom-filter-only enable-etw-stack-walking
enable-experimental-regexp-engine enable-experimental-regexp-engine-on-excessive-backtracks enable-f16c
enable-fma3 enable-lazy-source-positions enable-lzcnt enable-neon enable-popcnt
enable-regexp-unaligned-accesses enable-sahf enable-sharedarraybuffer-per-context enable-slow-asserts
enable-source-at-csa-bind enable-sse3 enable-sse4-1 enable-sse4-2 enable-ssse3 enable-sudiv
enable-testing-opcode-in-wasm enable-unconditional-write-barriers enable-vfp3 ephemeron-fixpoint-iterations
etw-trace-debug exit-on-contradictory-flags experimental experimental-embedder-instance-types
experimental-flush-embedded-blob-icache experimental-regexp-engine-capture-group-opt
experimental-regexp-engine-capture-group-opt-max-memory-usage experimental-report-exceptions-from-callbacks
experimental-stack-trace-frames experimental-wasm-assume-ref-cast-succeeds experimental-wasm-branch-hinting
experimental-wasm-compilation-hints experimental-wasm-custom-descriptors experimental-wasm-exnref
experimental-wasm-fp16 experimental-wasm-growable-stacks experimental-wasm-imported-strings
experimental-wasm-imported-strings-utf8 experimental-wasm-instruction-tracing experimental-wasm-jspi
experimental-wasm-legacy-eh experimental-wasm-memory-control experimental-wasm-pgo-from-file
experimental-wasm-pgo-to-file experimental-wasm-rab-integration experimental-wasm-ref-cast-nop
experimental-wasm-shared experimental-wasm-simd-opt experimental-wasm-skip-bounds-checks
experimental-wasm-skip-null-checks experimental-wasm-stack-switching experimental-wasm-stringref
experimental-wasm-type-reflection experimental-wasm-wasmfx expose-async-hooks expose-cputracemark-as
expose-externalize-string expose-gc expose-gc-as expose-ignition-statistics expose-inspector-scripts
expose-memory-corruption-api expose-statistics expose-trigger-failure extensible-ro-snapshot
external-memory-accounted-in-global-limit fast-api-allow-float-in-sim fast-map-update
fast-properties-soft-limit feedback-normalization fixed-array-bounds-checks flag flush-baseline-code
flush-bytecode flush-code-based-on-tab-visibility flush-code-based-on-time flush-liftoff-code
force-emit-interrupt-budget-checks force-long-branches force-marking-deque-overflows force-slow-path
freeze-flags-after-init future fuzzer-gc-analysis fuzzer-random-seed fuzzing
fuzzing-and-concurrent-recompilation gc-experiment-less-compaction gc-fake-mmap gc-global gc-interval
gc-memory-reducer-start-delay-ms gc-speed-uses-counters gc-stats gc-verbose gdbjit gdbjit-dump
gdbjit-dump-filter gdbjit-full hard-abort harmony harmony-import-attributes harmony-intl-best-fit-matcher
harmony-remove-intl-locale-info-getters harmony-shadow-realm harmony-shipping harmony-struct harmony-temporal
hash-seed heap-growing-percent heap-profiler-show-hidden-objects heap-profiler-trace-objects
heap-profiler-use-embedder-graph heap-snapshot-on-gc heap-snapshot-on-oom heap-snapshot-string-limit help
histogram-interval hole-fuzzing icu-timezone-data idle-gc-on-context-disposal
ignition-elide-noneffectful-bytecodes ignition-elide-redundant-tdz-checks ignition-filter-expression-positions
ignition-reo ignition-share-named-property-feedback incremental-marking
incremental-marking-for-gc-in-background incremental-marking-hard-trigger incremental-marking-soft-trigger
incremental-marking-start-user-visible incremental-marking-task incremental-marking-unified-schedule
initial-heap-size initial-old-space-size initial-shared-heap-size inline-new intel-jcc-erratum-mitigation
internalize-on-the-fly interpreted-frames-native-stack invocation-count-for-early-optimization
invocation-count-for-feedback-allocation invocation-count-for-maglev invocation-count-for-maglev-osr
invocation-count-for-maglev-with-delay invocation-count-for-osr invocation-count-for-turbofan jit-fuzzing
jitless js-atomics-pause js-base-64 js-decorators js-error-iserror js-explicit-resource-management
js-float16array js-promise-try js-regexp-duplicate-named-groups js-regexp-escape js-regexp-modifiers
js-shipping js-source-phase-imports js-staging json-stringify-fast-path lazy lazy-compile-dispatcher
lazy-compile-dispatcher-max-threads lazy-eval lazy-feedback-allocation lazy-new-space-shrinking lazy-streaming
liftoff liftoff-only lite-mode ll-prof local-off-stack-check log log-all log-code log-code-disassemble
log-colour log-deopt log-feedback-vector log-function-events log-ic log-internal-timer-events log-maps
log-maps-details log-or-trace-osr log-source-code log-source-position log-timer-events logfile
logfile-per-isolate maglev maglev-allocation-folding maglev-assert maglev-assert-stack-size
maglev-break-on-entry maglev-build-code-on-background maglev-cons-string-elision maglev-cse
maglev-deopt-data-on-background maglev-destroy-on-background maglev-escape-analysis maglev-filter
maglev-function-context-specialization maglev-future maglev-hoist-osr-value-phi-untagging
maglev-inline-api-calls maglev-inlining maglev-inlining-following-eager-order maglev-licm maglev-loop-peeling
maglev-loop-peeling-max-size maglev-loop-peeling-max-size-cumulative maglev-non-eager-inlining
maglev-object-tracking maglev-optimistic-peeled-loops maglev-osr maglev-overwrite-budget
maglev-overwrite-osr-budget maglev-pretenure-store-values maglev-print-feedback maglev-print-filter
maglev-print-inlined maglev-reuse-stack-slots maglev-skip-migration-check-for-polymorphic-access
maglev-speculative-hoist-phi-untagging maglev-stats maglev-stats-nvp maglev-untagged-phis
manual-evacuation-candidates-selection map-counters max-fast-properties max-heap-size
max-inlined-bytecode-size max-inlined-bytecode-size-absolute max-inlined-bytecode-size-cumulative
max-inlined-bytecode-size-small max-lazy max-maglev-hard-inline-depth max-maglev-inline-depth
max-maglev-inlined-bytecode-size max-maglev-inlined-bytecode-size-cumulative
max-maglev-inlined-bytecode-size-small max-old-space-size max-opt max-optimized-bytecode-size
max-semi-space-size max-serializer-nesting max-shared-heap-size max-stack-trace-source-length
max-valid-polymorphic-map-count max-wasm-functions mcpu mega-dom-ic memory-balancer memory-balancer-c-value
memory-protection-keys memory-reducer memory-reducer-favors-memory memory-reducer-for-small-heaps
memory-reducer-gc-count memory-reducer-respects-frozen-state memory-saver-mode
merge-background-deserialized-script-with-compilation-cache min-inlining-frequency
min-maglev-inlining-frequency min-semi-space-size minimum-invocations-after-ic-update
minimum-invocations-before-optimization minor-gc-task minor-gc-task-trigger minor-gc-task-with-lower-priority
minor-ms minor-ms-concurrent-marking-trigger minor-ms-max-new-space-capacity-mb minor-ms-max-page-age
minor-ms-min-lab-size-kb minor-ms-min-new-space-capacity-for-concurrent-marking-mb
minor-ms-page-promotion-max-lab-threshold minor-ms-page-promotion-threshold minor-ms-shortcut-strings
minor-ms-trace-fragmentation mock-arraybuffer-allocator mock-arraybuffer-allocator-limit move-object-start
move-prototype-transitions-first multi-mapped-mock-allocator native-code-counters no-flag omit-default-ctors
opt optimize-for-size optimize-gc-for-battery optimize-maglev-optimizes-to-turbofan
optimize-on-next-call-optimizes-to-maglev osr-from-maglev osr-from-maglev-interrupt-scale-factor osr-to-tierup
page-promotion page-promotion-threshold parallel-compaction parallel-compile-tasks-for-eager-toplevel
parallel-compile-tasks-for-lazy parallel-marking parallel-pause-for-gc-in-background parallel-pointer-update
parallel-reclaim-unmodified-wrappers parallel-scavenge parallel-weak-ref-clearing parse-only
partial-constant-pool perf-basic-prof perf-basic-prof-only-functions perf-basic-prof-path perf-prof
perf-prof-annotate-wasm perf-prof-delete-file perf-prof-path perf-prof-unwinding-info perfetto-code-logger
polymorphic-inlining precise-object-pinning predictable predictable-and-random-seed-is-0
predictable-gc-schedule prepare-always-turbofan print-all-code print-all-exceptions print-ast
print-break-location print-builtin-code print-builtin-code-filter print-builtin-size print-bytecode
print-bytecode-filter print-code print-code-verbose print-deopt-stress print-feature-flags-json
print-flag-values print-global-handles print-handles print-maglev-code print-maglev-deopt-verbose
print-maglev-graph print-maglev-graphs print-opt-code print-opt-code-filter print-opt-source
print-regexp-bytecode print-regexp-code print-scopes print-wasm-code print-wasm-code-function-index
print-wasm-offheap-memory-size print-wasm-stub-code prof prof-browser-mode prof-cpp prof-sampling-interval
profile-deserialization profile-guided-optimization profile-guided-optimization-for-empty-feedback-vector
profile-heap-snapshot random-gc-interval random-seed randomize-all-allocations rcs rcs-cpu-time
reclaim-unmodified-wrappers redirect-code-traces redirect-code-traces-to regexp-backtracks-before-fallback
regexp-interpret-all regexp-optimization regexp-peephole-optimization regexp-possessive-quantifier
regexp-results-cache regexp-simd regexp-tier-up regexp-tier-up-ticks rehash-snapshot reopt-after-lazy-deopts
reorder-builtins reserve-inline-budget-scale-factor retain-maps-for-n-gc reuse-scope-infos runtime-call-stats
sampling-heap-profiler-suppress-randomness sandbox-fuzzing sandbox-testing
scavenger-conservative-object-pinning scavenger-max-new-space-capacity-mb scavenger-precise-object-pinning
scavenger-promote-quarantined-pages script-context-mutable-heap-int32 script-context-mutable-heap-number
script-streaming semi-space-growth-factor separate-gc-phases serialization-statistics shared-heap
shared-string-table short-builtin-calls shortcut-strings-with-stack sim-abort-on-bad-auth
sim-arm64-optional-features single-generation single-threaded single-threaded-gc
single-threaded-gc-in-background slow-debug-code slow-histograms sparkplug sparkplug-filter
sparkplug-needs-short-builtins stack-size stack-trace-limit stack-trace-on-illegal startup-blob startup-src
sticky-mark-bits stress-background-compile stress-branch-hinting stress-compaction stress-compaction-random
stress-concurrent-allocation stress-concurrent-inlining stress-concurrent-inlining-attach-code
stress-flush-code stress-gc-during-compilation stress-ic stress-incremental-marking stress-inline
stress-lazy-compilation stress-lazy-source-positions stress-maglev stress-marking
stress-per-context-marking-worklist stress-runs stress-sampling-allocation-profiler stress-scavenge
stress-scavenger-conservative-object-pinning stress-scavenger-conservative-object-pinning-random
stress-snapshot stress-turbo-late-spilling stress-validate-asm stress-wasm-code-gc stress-wasm-memory-moving
stress-wasm-stack-switching strict-termination-checks string-slices super-ic suppress-asm-messages
switch-table-min-cases switch-table-spread-threshold target-arch target-is-simulator target-os
test-small-max-function-context-stub-size testing-bool-flag testing-d8-test-runner testing-float-flag
testing-int-flag testing-maybe-bool-flag testing-prng-seed testing-string-flag text-is-readable trace
trace-all-uses trace-allocation-stack-interval trace-asm-parser trace-asm-scanner trace-asm-time
trace-backing-store trace-baseline trace-baseline-batch-compilation trace-block-coverage
trace-code-range-allocation trace-compilation-dependencies trace-compiler-dispatcher trace-concurrent-marking
trace-concurrent-recompilation trace-context-disposal trace-contexts trace-creation-allocation-sites
trace-deopt trace-deopt-verbose trace-deserialization trace-detached-contexts trace-duplicate-threshold-kb
trace-elements-transitions trace-environment-liveness trace-evacuation trace-evacuation-candidates
trace-experimental-regexp-engine trace-file-names trace-flush-code trace-for-in-enumerate trace-fragmentation
trace-fragmentation-verbose trace-gc trace-gc-freelists trace-gc-freelists-verbose trace-gc-heap-layout
trace-gc-heap-layout-ignore-minor-gc trace-gc-ignore-scavenger trace-gc-nvp trace-gc-object-stats
trace-gc-verbose trace-generalization trace-heap-broker trace-heap-broker-verbose trace-ignition-codegen
trace-ignition-dispatches-output-file trace-incremental-marking trace-isolates trace-lazy trace-liftoff
trace-maglev-escape-analysis trace-maglev-graph-building trace-maglev-inlining trace-maglev-inlining-verbose
trace-maglev-loop-speeling trace-maglev-object-tracking trace-maglev-phi-untagging trace-maglev-regalloc
trace-memory-balancer trace-memory-reducer trace-migration trace-minor-ms-parallel-marking trace-module-status
trace-mutator-utilization trace-normalization trace-opt trace-opt-stats trace-opt-status trace-opt-verbose
trace-osr trace-page-promotions trace-parallel-scavenge trace-pending-allocations trace-pretenuring
trace-pretenuring-statistics trace-protector-invalidation trace-prototype-users trace-rail
trace-read-only-promotion trace-read-only-promotion-verbose trace-regexp-assembler trace-regexp-bytecodes
trace-regexp-graph trace-regexp-parser trace-regexp-peephole-optimization trace-regexp-tier-up
trace-representation trace-serializer trace-side-effect-free-debug-evaluate trace-store-elimination
trace-stress-marking trace-stress-scavenge trace-temporal trace-track-allocation-sites trace-turbo
trace-turbo-alloc trace-turbo-ceq trace-turbo-cfg-file trace-turbo-escape trace-turbo-file-prefix
trace-turbo-filter trace-turbo-graph trace-turbo-inlining trace-turbo-jt trace-turbo-load-elimination
trace-turbo-loop trace-turbo-path trace-turbo-reduction trace-turbo-scheduled trace-turbo-scheduler
trace-turbo-stack-accesses trace-turbo-trimming trace-turbo-types trace-unmapper trace-verify-csa trace-wasm
trace-wasm-code-gc trace-wasm-compilation-times trace-wasm-compiler trace-wasm-decoder trace-wasm-inlining
trace-wasm-instances trace-wasm-lazy-compilation trace-wasm-loop-peeling trace-wasm-memory
trace-wasm-native-heap trace-wasm-offheap-memory trace-wasm-serialization trace-wasm-stack-switching
trace-wasm-streaming trace-wasm-typer trace-zone-stats trace-zone-type-stats track-detached-contexts
track-field-types track-gc-object-stats transition-strings-during-gc-with-stack trap-on-abort
turbo-allocation-folding turbo-cf-optimization turbo-collect-feedback-in-generic-lowering
turbo-compress-frame-translations turbo-elide-frames turbo-escape turbo-fast-api-calls turbo-filter
turbo-inline-array-builtins turbo-inline-js-wasm-calls turbo-inlining turbo-instruction-scheduling turbo-jt
turbo-load-elimination turbo-log-builtins-count-input turbo-loop-peeling turbo-loop-rotation
turbo-loop-variable turbo-move-optimization turbo-optimize-apply turbo-optimize-inlined-js-wasm-wrappers
turbo-optimize-math-minmax turbo-profiling turbo-profiling-input turbo-profiling-output
turbo-profiling-verbose turbo-rewrite-far-jumps turbo-splitting turbo-stats turbo-stats-nvp turbo-stats-wasm
turbo-store-elimination turbo-stress-instruction-scheduling turbo-string-builder turbo-typer-hardening
turbo-verify turbo-verify-allocation turbo-verify-machine-graph turbo-wasm-address-reassociation turbofan
turbolev turbolev-future turbolev-non-eager-inlining turboshaft turboshaft-assert-types turboshaft-csa
turboshaft-enable-debug-features turboshaft-load-elimination turboshaft-loop-unrolling
turboshaft-string-concat-escape-analysis turboshaft-trace-emitted turboshaft-trace-intermediate-reductions
turboshaft-trace-load-elimination turboshaft-trace-reduction turboshaft-typed-optimizations
turboshaft-wasm-in-js-inlining turboshaft-wasm-load-elimination typed-array-length-loading unbox-double-arrays
update-allocation-limits-after-loading use-external-strings use-ic use-marking-progress-bar
use-original-message-for-stack-trace use-osr use-std-math-pow use-strict v8-os-page-size validate-asm
verify-code-merge verify-csa verify-heap verify-predictable verify-simplified-lowering
verify-snapshot-checksum vtune-prof-annotate-wasm warn-about-builtin-profile-data wasm-async-compilation
wasm-bounds-checks wasm-caching-hard-threshold wasm-caching-threshold wasm-caching-timeout-ms
wasm-capi-thread-pool-size wasm-code-gc wasm-debug-mask-for-testing wasm-deopt wasm-deopts-per-function-limit
wasm-disassembly-max-mb wasm-dynamic-tiering wasm-eager-tier-up-function wasm-enforce-bounds-checks
wasm-fast-api wasm-fuzzer-gen-test wasm-generic-wrapper wasm-inlining wasm-inlining-budget
wasm-inlining-call-indirect wasm-inlining-factor wasm-inlining-ignore-call-counts wasm-inlining-max-size
wasm-inlining-min-budget wasm-jitless wasm-jitless-if-available-for-testing wasm-lazy-compilation
wasm-lazy-validation wasm-loop-peeling wasm-loop-peeling-max-size wasm-loop-unrolling wasm-math-intrinsics
wasm-max-code-space-size-mb wasm-max-committed-code-mb wasm-max-initial-code-space-reservation
wasm-max-mem-pages wasm-max-module-size wasm-max-table-size wasm-memory64-trap-handling
wasm-native-module-cache wasm-num-compilation-tasks wasm-opt wasm-simd-ssse3-codegen wasm-stack-checks
wasm-stack-switching-stack-size wasm-staging wasm-sync-tier-up wasm-test-streaming wasm-tier-mask-for-testing
wasm-tier-up wasm-tier-up-filter wasm-tiering-budget wasm-trace-native wasm-wrapper-tiering-budget
win64-unwinding-info zero-unused-memory zone-stats-tolerance
"""
KNOWN="""
--abort-on-bad-builtin-profile-data --abort-on-contradictory-flags --abort-on-far-code-range
--abort-on-uncaught-exception --additive-safe-int-feedback --addons --adjust-os-scheduling-parameters
--allocation-buffer-parking --allocation-site-pretenuring --allocation-site-tracking --allow-addons
--allow-allocation-in-fast-api-call --allow-child-process --allow-fs-read --allow-fs-write --allow-inspector
--allow-natives-for-differential-fuzzing --allow-natives-syntax --allow-openssl-store
--allow-overwriting-for-next-flag --allow-unsafe-function-constructor --allow-wasi --allow-worker --always-osr
--always-osr-from-maglev --always-sparkplug --always-turbofan --always-use-string-forwarding-table
--analyze-environment-liveness --arm-arch --asm-wasm-lazy-compilation --assert-types --async-context-frame
--async-stack-traces --baseline-batch-compilation --baseline-batch-compilation-threshold --battery-saver-mode
--better-code-range-allocation --black-allocated-pages --build-snapshot --build-snapshot-config
--builtin-subclassing --builtins-in-stack-traces --bytecode-old-age --bytecode-old-time
--cache-prototype-transitions --cet-compatible --check --check-handle-count --clear-exceptions-on-js-entry
--clear-free-memory --clone-object-sidestep-transitions --code-comments --code-stats --compact
--compact-code-space --compact-code-space-with-stack --compact-on-every-full-gc --compact-with-stack
--compilation-cache --completion-bash --concurrent-array-buffer-sweeping --concurrent-builtin-generation
--concurrent-cache-deserialization --concurrent-maglev-high-priority-threads --concurrent-maglev-max-threads
--concurrent-marking --concurrent-marking-high-priority-threads --concurrent-marking-max-worker-num
--concurrent-minor-ms-marking --concurrent-osr --concurrent-recompilation --concurrent-recompilation-delay
--concurrent-recompilation-front-running --concurrent-recompilation-queue-length --concurrent-sparkplug
--concurrent-sparkplug-high-priority-threads --concurrent-sparkplug-max-threads --concurrent-sweeping
--concurrent-turbo-tracing --concurrent-turbofan-max-threads --conditions --conservative-stack-scanning
--const-tracking-let --correctness-fuzzer-suppressions --cppgc-random-gc-interval --cppgc-young-generation
--cppheap-concurrent-marking --cppheap-incremental-marking --cpu-prof --cpu-prof-dir --cpu-prof-interval
--cpu-prof-name --cpu-profiler-sampling-interval --csa-trap-on-node --debug --debug-arraybuffer-allocations
--debug-brk --debug-code --debug-port --decommit-pooled-pages --default-to-experimental-regexp-engine
--deopt-every-n-times --deprecation --detailed-error-stack-trace --detailed-line-info
--detect-ineffective-gcs-near-heap-limit --diagnostic-dir --dict-property-const-tracking --direct-handle
--disable-abortjs --disable-optimizing-compilers --disable-proto --disable-sigusr1 --disable-warning
--disable-wasm-trap-handler --disable-write-barriers --disallow-code-generation-from-strings
--dns-result-order --dump-allocations-digest-at-alloc --dump-builtins-hashes-to-file --dump-wasm-module
--dump-wasm-module-path --efficiency-mode --efficiency-mode-delay-turbofan --efficiency-mode-disable-turbofan
--efficiency-mode-for-tiering-heuristics --embedded-src --embedded-variant --empty-context-extension-dep
--enable-32dregs --enable-allocation-folding --enable-armv7 --enable-armv8 --enable-avx --enable-avx-vnni
--enable-avx-vnni-int8 --enable-avx2 --enable-bmi1 --enable-bmi2 --enable-enumerated-keyed-access-bytecode
--enable-etw-by-custom-filter-only --enable-etw-stack-walking --enable-experimental-regexp-engine
--enable-experimental-regexp-engine-on-excessive-backtracks --enable-f16c --enable-fips
--enable-fips-indicator-events --enable-fma3 --enable-lazy-source-positions --enable-lzcnt --enable-neon
--enable-network-family-autoselection --enable-popcnt --enable-regexp-unaligned-accesses --enable-sahf
--enable-sharedarraybuffer-per-context --enable-slow-asserts --enable-source-at-csa-bind --enable-source-maps
--enable-sse3 --enable-sse4-1 --enable-sse4-2 --enable-ssse3 --enable-sudiv --enable-testing-opcode-in-wasm
--enable-unconditional-write-barriers --enable-vfp3 --entry-url --env-file --env-file-if-exists
--ephemeron-fixpoint-iterations --es-module-specifier-resolution --etw-trace-debug --eval
--exit-on-contradictory-flags --experimental --experimental-abortcontroller --experimental-addon-modules
--experimental-config-file --experimental-default-config-file --experimental-detect-module
--experimental-embedder-instance-types --experimental-eventsource --experimental-fetch
--experimental-flush-embedded-blob-icache --experimental-global-customevent --experimental-global-navigator
--experimental-global-webcrypto --experimental-import-meta-resolve --experimental-import-text
--experimental-inspector-network-resource --experimental-json-modules --experimental-loader
--experimental-modules --experimental-network-inspection --experimental-package-map
--experimental-print-required-tla --experimental-quic --experimental-regexp-engine-capture-group-opt
--experimental-regexp-engine-capture-group-opt-max-memory-usage --experimental-repl-await
--experimental-report --experimental-report-exceptions-from-callbacks --experimental-require-module
--experimental-sea-config --experimental-shadow-realm --experimental-specifier-resolution
--experimental-sqlite --experimental-stack-trace-frames --experimental-storage-inspection
--experimental-stream-iter --experimental-strip-types --experimental-test-coverage
--experimental-test-isolation --experimental-test-module-mocks --experimental-test-snapshots
--experimental-test-tag-filter --experimental-top-level-await --experimental-transform-types
--experimental-vm-modules --experimental-wasi-unstable-preview1 --experimental-wasm-assume-ref-cast-succeeds
--experimental-wasm-branch-hinting --experimental-wasm-compilation-hints
--experimental-wasm-custom-descriptors --experimental-wasm-exnref --experimental-wasm-fp16
--experimental-wasm-growable-stacks --experimental-wasm-imported-strings
--experimental-wasm-imported-strings-utf8 --experimental-wasm-instruction-tracing --experimental-wasm-jspi
--experimental-wasm-legacy-eh --experimental-wasm-memory-control --experimental-wasm-modules
--experimental-wasm-pgo-from-file --experimental-wasm-pgo-to-file --experimental-wasm-rab-integration
--experimental-wasm-ref-cast-nop --experimental-wasm-shared --experimental-wasm-simd-opt
--experimental-wasm-skip-bounds-checks --experimental-wasm-skip-null-checks
--experimental-wasm-stack-switching --experimental-wasm-stringref --experimental-wasm-type-reflection
--experimental-wasm-wasmfx --experimental-websocket --experimental-webstorage --experimental-worker
--experimental-worker-inspection --expose-async-hooks --expose-cputracemark-as --expose-externalize-string
--expose-gc --expose-gc-as --expose-ignition-statistics --expose-inspector-scripts --expose-internals
--expose-memory-corruption-api --expose-statistics --expose-trigger-failure --extensible-ro-snapshot
--external-memory-accounted-in-global-limit --extra-info-on-fatal-exception --fast-api-allow-float-in-sim
--fast-map-update --fast-properties-soft-limit --feedback-normalization --fixed-array-bounds-checks --flag
--flush-baseline-code --flush-bytecode --flush-code-based-on-tab-visibility --flush-code-based-on-time
--flush-liftoff-code --force-async-hooks-checks --force-context-aware --force-emit-interrupt-budget-checks
--force-fips --force-long-branches --force-marking-deque-overflows --force-node-api-uncaught-exceptions-policy
--force-slow-path --freeze-flags-after-init --frozen-intrinsics --future --fuzzer-gc-analysis
--fuzzer-random-seed --fuzzing --fuzzing-and-concurrent-recompilation --gc-experiment-less-compaction
--gc-fake-mmap --gc-global --gc-interval --gc-memory-reducer-start-delay-ms --gc-speed-uses-counters
--gc-stats --gc-verbose --gdbjit --gdbjit-dump --gdbjit-dump-filter --gdbjit-full --global-search-paths
--hard-abort --harmony --harmony-import-attributes --harmony-intl-best-fit-matcher
--harmony-remove-intl-locale-info-getters --harmony-shadow-realm --harmony-shipping --harmony-struct
--harmony-temporal --hash-seed --heap-growing-percent --heap-prof --heap-prof-dir --heap-prof-interval
--heap-prof-name --heap-profiler-show-hidden-objects --heap-profiler-trace-objects
--heap-profiler-use-embedder-graph --heap-snapshot-on-gc --heap-snapshot-on-oom --heap-snapshot-string-limit
--heapsnapshot-near-heap-limit --heapsnapshot-signal --help --histogram-interval --hole-fuzzing --http-parser
--icu-data-dir --icu-timezone-data --idle-gc-on-context-disposal --ignition-elide-noneffectful-bytecodes
--ignition-elide-redundant-tdz-checks --ignition-filter-expression-positions --ignition-reo
--ignition-share-named-property-feedback --import --incremental-marking
--incremental-marking-for-gc-in-background --incremental-marking-hard-trigger
--incremental-marking-soft-trigger --incremental-marking-start-user-visible --incremental-marking-task
--incremental-marking-unified-schedule --initial-heap-size --initial-old-space-size --initial-shared-heap-size
--inline-new --input-type --insecure-http-parser --inspect --inspect-brk --inspect-brk-node --inspect-port
--inspect-publish-uid --inspect-wait --intel-jcc-erratum-mitigation --interactive --internalize-on-the-fly
--interpreted-frames-native-stack --invocation-count-for-early-optimization
--invocation-count-for-feedback-allocation --invocation-count-for-maglev --invocation-count-for-maglev-osr
--invocation-count-for-maglev-with-delay --invocation-count-for-osr --invocation-count-for-turbofan
--jit-fuzzing --jitless --js-atomics-pause --js-base-64 --js-decorators --js-error-iserror
--js-explicit-resource-management --js-float16array --js-promise-try --js-regexp-duplicate-named-groups
--js-regexp-escape --js-regexp-modifiers --js-shipping --js-source-phase-imports --js-staging
--json-stringify-fast-path --lazy --lazy-compile-dispatcher --lazy-compile-dispatcher-max-threads --lazy-eval
--lazy-feedback-allocation --lazy-new-space-shrinking --lazy-streaming --liftoff --liftoff-only --lite-mode
--ll-prof --loader --local-off-stack-check --localstorage-file --log --log-all --log-code
--log-code-disassemble --log-colour --log-deopt --log-feedback-vector --log-function-events --log-ic
--log-internal-timer-events --log-maps --log-maps-details --log-or-trace-osr --log-source-code
--log-source-position --log-timer-events --logfile --logfile-per-isolate --maglev --maglev-allocation-folding
--maglev-assert --maglev-assert-stack-size --maglev-break-on-entry --maglev-build-code-on-background
--maglev-cons-string-elision --maglev-cse --maglev-deopt-data-on-background --maglev-destroy-on-background
--maglev-escape-analysis --maglev-filter --maglev-function-context-specialization --maglev-future
--maglev-hoist-osr-value-phi-untagging --maglev-inline-api-calls --maglev-inlining
--maglev-inlining-following-eager-order --maglev-licm --maglev-loop-peeling --maglev-loop-peeling-max-size
--maglev-loop-peeling-max-size-cumulative --maglev-non-eager-inlining --maglev-object-tracking
--maglev-optimistic-peeled-loops --maglev-osr --maglev-overwrite-budget --maglev-overwrite-osr-budget
--maglev-pretenure-store-values --maglev-print-feedback --maglev-print-filter --maglev-print-inlined
--maglev-reuse-stack-slots --maglev-skip-migration-check-for-polymorphic-access
--maglev-speculative-hoist-phi-untagging --maglev-stats --maglev-stats-nvp --maglev-untagged-phis
--manual-evacuation-candidates-selection --map-counters --max-fast-properties --max-heap-size
--max-http-header-size --max-inlined-bytecode-size --max-inlined-bytecode-size-absolute
--max-inlined-bytecode-size-cumulative --max-inlined-bytecode-size-small --max-lazy
--max-maglev-hard-inline-depth --max-maglev-inline-depth --max-maglev-inlined-bytecode-size
--max-maglev-inlined-bytecode-size-cumulative --max-maglev-inlined-bytecode-size-small --max-old-space-size
--max-old-space-size-percentage --max-opt --max-optimized-bytecode-size --max-semi-space-size
--max-serializer-nesting --max-shared-heap-size --max-stack-trace-source-length
--max-valid-polymorphic-map-count --max-wasm-functions --mcpu --mega-dom-ic --memory-balancer
--memory-balancer-c-value --memory-protection-keys --memory-reducer --memory-reducer-favors-memory
--memory-reducer-for-small-heaps --memory-reducer-gc-count --memory-reducer-respects-frozen-state
--memory-saver-mode --merge-background-deserialized-script-with-compilation-cache --min-inlining-frequency
--min-maglev-inlining-frequency --min-semi-space-size --minimum-invocations-after-ic-update
--minimum-invocations-before-optimization --minor-gc-task --minor-gc-task-trigger
--minor-gc-task-with-lower-priority --minor-ms --minor-ms-concurrent-marking-trigger
--minor-ms-max-new-space-capacity-mb --minor-ms-max-page-age --minor-ms-min-lab-size-kb
--minor-ms-min-new-space-capacity-for-concurrent-marking-mb --minor-ms-page-promotion-max-lab-threshold
--minor-ms-page-promotion-threshold --minor-ms-shortcut-strings --minor-ms-trace-fragmentation
--mock-arraybuffer-allocator --mock-arraybuffer-allocator-limit --move-object-start
--move-prototype-transitions-first --multi-mapped-mock-allocator --napi-modules --native-code-counters
--network-family-autoselection --network-family-autoselection-attempt-timeout --no-flag --node-memory-debug
--node-snapshot --omit-default-ctors --openssl-config --openssl-legacy-provider --openssl-shared-config --opt
--optimize-for-size --optimize-gc-for-battery --optimize-maglev-optimizes-to-turbofan
--optimize-on-next-call-optimizes-to-maglev --osr-from-maglev --osr-from-maglev-interrupt-scale-factor
--osr-to-tierup --page-promotion --page-promotion-threshold --parallel-compaction
--parallel-compile-tasks-for-eager-toplevel --parallel-compile-tasks-for-lazy --parallel-marking
--parallel-pause-for-gc-in-background --parallel-pointer-update --parallel-reclaim-unmodified-wrappers
--parallel-scavenge --parallel-weak-ref-clearing --parse-only --partial-constant-pool --pending-deprecation
--perf-basic-prof --perf-basic-prof-only-functions --perf-basic-prof-path --perf-prof
--perf-prof-annotate-wasm --perf-prof-delete-file --perf-prof-path --perf-prof-unwinding-info
--perfetto-code-logger --permission --permission-audit --polymorphic-inlining --precise-object-pinning
--predictable --predictable-and-random-seed-is-0 --predictable-gc-schedule --prepare-always-turbofan
--preserve-symlinks --preserve-symlinks-main --print --print-all-code --print-all-exceptions --print-ast
--print-break-location --print-builtin-code --print-builtin-code-filter --print-builtin-size --print-bytecode
--print-bytecode-filter --print-code --print-code-verbose --print-deopt-stress --print-feature-flags-json
--print-flag-values --print-global-handles --print-handles --print-maglev-code --print-maglev-deopt-verbose
--print-maglev-graph --print-maglev-graphs --print-opt-code --print-opt-code-filter --print-opt-source
--print-regexp-bytecode --print-regexp-code --print-scopes --print-wasm-code --print-wasm-code-function-index
--print-wasm-offheap-memory-size --print-wasm-stub-code --prof --prof-browser-mode --prof-cpp --prof-process
--prof-sampling-interval --profile-deserialization --profile-guided-optimization
--profile-guided-optimization-for-empty-feedback-vector --profile-heap-snapshot --random-gc-interval
--random-seed --randomize-all-allocations --rcs --rcs-cpu-time --reclaim-unmodified-wrappers
--redirect-code-traces --redirect-code-traces-to --redirect-warnings --regexp-backtracks-before-fallback
--regexp-interpret-all --regexp-optimization --regexp-peephole-optimization --regexp-possessive-quantifier
--regexp-results-cache --regexp-simd --regexp-tier-up --regexp-tier-up-ticks --rehash-snapshot
--reopt-after-lazy-deopts --reorder-builtins --report-compact --report-dir --report-directory
--report-exclude-env --report-exclude-network --report-filename --report-on-fatalerror --report-on-signal
--report-signal --report-uncaught-exception --require --require-module --reserve-inline-budget-scale-factor
--retain-maps-for-n-gc --reuse-scope-infos --run --runtime-call-stats
--sampling-heap-profiler-suppress-randomness --sandbox-fuzzing --sandbox-testing
--scavenger-conservative-object-pinning --scavenger-max-new-space-capacity-mb
--scavenger-precise-object-pinning --scavenger-promote-quarantined-pages --script-context-mutable-heap-int32
--script-context-mutable-heap-number --script-streaming --secure-heap --secure-heap-min --security-revert
--security-reverts --semi-space-growth-factor --separate-gc-phases --serialization-statistics --shared-heap
--shared-string-table --short-builtin-calls --shortcut-strings-with-stack --sim-abort-on-bad-auth
--sim-arm64-optional-features --single-generation --single-threaded --single-threaded-gc
--single-threaded-gc-in-background --slow-debug-code --slow-histograms --snapshot-blob --sparkplug
--sparkplug-filter --sparkplug-needs-short-builtins --stack-size --stack-trace-limit --stack-trace-on-illegal
--startup-blob --startup-src --sticky-mark-bits --stress-background-compile --stress-branch-hinting
--stress-compaction --stress-compaction-random --stress-concurrent-allocation --stress-concurrent-inlining
--stress-concurrent-inlining-attach-code --stress-flush-code --stress-gc-during-compilation --stress-ic
--stress-incremental-marking --stress-inline --stress-lazy-compilation --stress-lazy-source-positions
--stress-maglev --stress-marking --stress-per-context-marking-worklist --stress-runs
--stress-sampling-allocation-profiler --stress-scavenge --stress-scavenger-conservative-object-pinning
--stress-scavenger-conservative-object-pinning-random --stress-snapshot --stress-turbo-late-spilling
--stress-validate-asm --stress-wasm-code-gc --stress-wasm-memory-moving --stress-wasm-stack-switching
--strict-termination-checks --string-slices --strip-types --super-ic --suppress-asm-messages
--switch-table-min-cases --switch-table-spread-threshold --target-arch --target-is-simulator --target-os
--test --test-concurrency --test-coverage-branches --test-coverage-exclude --test-coverage-functions
--test-coverage-include --test-coverage-lines --test-force-exit --test-global-setup --test-isolation
--test-name-pattern --test-only --test-random-seed --test-randomize --test-reporter
--test-reporter-destination --test-rerun-failures --test-shard --test-skip-pattern
--test-small-max-function-context-stub-size --test-timeout --test-udp-no-try-send --test-update-snapshots
--testing-bool-flag --testing-d8-test-runner --testing-float-flag --testing-int-flag --testing-maybe-bool-flag
--testing-prng-seed --testing-string-flag --text-is-readable --throw-deprecation --title --tls-cipher-list
--tls-keylog --tls-max-v1.2 --tls-max-v1.3 --tls-min-v1.0 --tls-min-v1.1 --tls-min-v1.2 --tls-min-v1.3 --trace
--trace-all-uses --trace-allocation-stack-interval --trace-asm-parser --trace-asm-scanner --trace-asm-time
--trace-backing-store --trace-baseline --trace-baseline-batch-compilation --trace-block-coverage
--trace-code-range-allocation --trace-compilation-dependencies --trace-compiler-dispatcher
--trace-concurrent-marking --trace-concurrent-recompilation --trace-context-disposal --trace-contexts
--trace-creation-allocation-sites --trace-deopt --trace-deopt-verbose --trace-deprecation
--trace-deserialization --trace-detached-contexts --trace-duplicate-threshold-kb --trace-elements-transitions
--trace-env --trace-env-js-stack --trace-env-native-stack --trace-environment-liveness --trace-evacuation
--trace-evacuation-candidates --trace-event-categories --trace-event-file-pattern --trace-events-enabled
--trace-exit --trace-experimental-regexp-engine --trace-file-names --trace-flush-code --trace-for-in-enumerate
--trace-fragmentation --trace-fragmentation-verbose --trace-gc --trace-gc-freelists
--trace-gc-freelists-verbose --trace-gc-heap-layout --trace-gc-heap-layout-ignore-minor-gc
--trace-gc-ignore-scavenger --trace-gc-nvp --trace-gc-object-stats --trace-gc-verbose --trace-generalization
--trace-heap-broker --trace-heap-broker-verbose --trace-ignition-codegen
--trace-ignition-dispatches-output-file --trace-incremental-marking --trace-isolates --trace-lazy
--trace-liftoff --trace-maglev-escape-analysis --trace-maglev-graph-building --trace-maglev-inlining
--trace-maglev-inlining-verbose --trace-maglev-loop-speeling --trace-maglev-object-tracking
--trace-maglev-phi-untagging --trace-maglev-regalloc --trace-memory-balancer --trace-memory-reducer
--trace-migration --trace-minor-ms-parallel-marking --trace-module-status --trace-mutator-utilization
--trace-normalization --trace-opt --trace-opt-stats --trace-opt-status --trace-opt-verbose --trace-osr
--trace-page-promotions --trace-parallel-scavenge --trace-pending-allocations --trace-pretenuring
--trace-pretenuring-statistics --trace-promises --trace-protector-invalidation --trace-prototype-users
--trace-rail --trace-read-only-promotion --trace-read-only-promotion-verbose --trace-regexp-assembler
--trace-regexp-bytecodes --trace-regexp-graph --trace-regexp-parser --trace-regexp-peephole-optimization
--trace-regexp-tier-up --trace-representation --trace-require-module --trace-serializer
--trace-side-effect-free-debug-evaluate --trace-sigint --trace-store-elimination --trace-stress-marking
--trace-stress-scavenge --trace-sync-io --trace-temporal --trace-tls --trace-track-allocation-sites
--trace-turbo --trace-turbo-alloc --trace-turbo-ceq --trace-turbo-cfg-file --trace-turbo-escape
--trace-turbo-file-prefix --trace-turbo-filter --trace-turbo-graph --trace-turbo-inlining --trace-turbo-jt
--trace-turbo-load-elimination --trace-turbo-loop --trace-turbo-path --trace-turbo-reduction
--trace-turbo-scheduled --trace-turbo-scheduler --trace-turbo-stack-accesses --trace-turbo-trimming
--trace-turbo-types --trace-uncaught --trace-unmapper --trace-verify-csa --trace-warnings --trace-wasm
--trace-wasm-code-gc --trace-wasm-compilation-times --trace-wasm-compiler --trace-wasm-decoder
--trace-wasm-inlining --trace-wasm-instances --trace-wasm-lazy-compilation --trace-wasm-loop-peeling
--trace-wasm-memory --trace-wasm-native-heap --trace-wasm-offheap-memory --trace-wasm-serialization
--trace-wasm-stack-switching --trace-wasm-streaming --trace-wasm-typer --trace-zone-stats
--trace-zone-type-stats --track-detached-contexts --track-field-types --track-gc-object-stats
--track-heap-objects --transition-strings-during-gc-with-stack --trap-on-abort --turbo-allocation-folding
--turbo-cf-optimization --turbo-collect-feedback-in-generic-lowering --turbo-compress-frame-translations
--turbo-elide-frames --turbo-escape --turbo-fast-api-calls --turbo-filter --turbo-inline-array-builtins
--turbo-inline-js-wasm-calls --turbo-inlining --turbo-instruction-scheduling --turbo-jt
--turbo-load-elimination --turbo-log-builtins-count-input --turbo-loop-peeling --turbo-loop-rotation
--turbo-loop-variable --turbo-move-optimization --turbo-optimize-apply
--turbo-optimize-inlined-js-wasm-wrappers --turbo-optimize-math-minmax --turbo-profiling
--turbo-profiling-input --turbo-profiling-output --turbo-profiling-verbose --turbo-rewrite-far-jumps
--turbo-splitting --turbo-stats --turbo-stats-nvp --turbo-stats-wasm --turbo-store-elimination
--turbo-stress-instruction-scheduling --turbo-string-builder --turbo-typer-hardening --turbo-verify
--turbo-verify-allocation --turbo-verify-machine-graph --turbo-wasm-address-reassociation --turbofan
--turbolev --turbolev-future --turbolev-non-eager-inlining --turboshaft --turboshaft-assert-types
--turboshaft-csa --turboshaft-enable-debug-features --turboshaft-load-elimination --turboshaft-loop-unrolling
--turboshaft-string-concat-escape-analysis --turboshaft-trace-emitted
--turboshaft-trace-intermediate-reductions --turboshaft-trace-load-elimination --turboshaft-trace-reduction
--turboshaft-typed-optimizations --turboshaft-wasm-in-js-inlining --turboshaft-wasm-load-elimination
--typed-array-length-loading --unbox-double-arrays --unhandled-rejections
--update-allocation-limits-after-loading --use-bundled-ca --use-env-proxy --use-external-strings --use-ic
--use-largepages --use-marking-progress-bar --use-openssl-ca --use-original-message-for-stack-trace --use-osr
--use-std-math-pow --use-strict --use-system-ca --v8-options --v8-os-page-size --v8-pool-size --validate-asm
--verify-base-objects --verify-code-merge --verify-csa --verify-heap --verify-predictable
--verify-simplified-lowering --verify-snapshot-checksum --version --vtune-prof-annotate-wasm
--warn-about-builtin-profile-data --warnings --wasm-async-compilation --wasm-bounds-checks
--wasm-caching-hard-threshold --wasm-caching-threshold --wasm-caching-timeout-ms --wasm-capi-thread-pool-size
--wasm-code-gc --wasm-debug-mask-for-testing --wasm-deopt --wasm-deopts-per-function-limit
--wasm-disassembly-max-mb --wasm-dynamic-tiering --wasm-eager-tier-up-function --wasm-enforce-bounds-checks
--wasm-fast-api --wasm-fuzzer-gen-test --wasm-generic-wrapper --wasm-inlining --wasm-inlining-budget
--wasm-inlining-call-indirect --wasm-inlining-factor --wasm-inlining-ignore-call-counts
--wasm-inlining-max-size --wasm-inlining-min-budget --wasm-jitless --wasm-jitless-if-available-for-testing
--wasm-lazy-compilation --wasm-lazy-validation --wasm-loop-peeling --wasm-loop-peeling-max-size
--wasm-loop-unrolling --wasm-math-intrinsics --wasm-max-code-space-size-mb --wasm-max-committed-code-mb
--wasm-max-initial-code-space-reservation --wasm-max-mem-pages --wasm-max-module-size --wasm-max-table-size
--wasm-memory64-trap-handling --wasm-native-module-cache --wasm-num-compilation-tasks --wasm-opt
--wasm-simd-ssse3-codegen --wasm-stack-checks --wasm-stack-switching-stack-size --wasm-staging
--wasm-sync-tier-up --wasm-test-streaming --wasm-tier-mask-for-testing --wasm-tier-up --wasm-tier-up-filter
--wasm-tiering-budget --wasm-trace-native --wasm-wrapper-tiering-budget --watch --watch-kill-signal
--watch-path --watch-preserve-output --win64-unwinding-info --zero-fill-buffers --zero-unused-memory
--zone-stats-tolerance
"""
import re
F='src/edge_cli.cc'
known=sorted(set(KNOWN.split())|set(re.findall(r'"(--[a-z0-9][a-z0-9_.-]*)=?"',open(F).read())))
sub(F,('''bool ValidateNegatedOption(const std::string& token, std::string* error_out) {
  if (token.rfind("--no-", 0) != 0) return true;''','''bool IsOptionOfNodeOrV8(const std::string& token) {
  static const std::unordered_set<std::string> kKnown = {
'''+''.join('      "%s",\n'%n for n in known)+'''  };
  std::string name = token.substr(0, token.find('='));
  for (size_t i = 2; i < name.size(); ++i) if (name[i] == '_') name[i] = '-';
  if (kKnown.count(name)) return true;
  // --no-x and --nox
  if (name.rfind("--no", 0) != 0) return false;
  return kKnown.count("--" + name.substr(name.rfind("--no-", 0) == 0 ? 5 : 4)) != 0;
}

bool ValidateNegatedOption(const std::string& token, std::string* error_out) {
  if (token.rfind("--", 0) != 0) return true;
  if (!IsOptionOfNodeOrV8(token)) {
    if (error_out != nullptr) *error_out = "bad option: " + token;
    return false;
  }
  if (token.rfind("--no-", 0) != 0) return true;
  static const std::unordered_set<std::string> kV8 = {
'''+''.join('      "--%s",\n'%n for n in V8.split())+'''  };
  if (kV8.count("--" + token.substr(5))) return true;'''))
