// vm-topic.mjs imports './accounts.mjs'. That file sits in the topic package beside it (the OS's
// accounts.mjs, packages/vm/src/machines.mjs installMachineHost), not in this directory; this
// declaration lets the type checker follow the import to the file the package takes it from.
export * from '../../../wasm-os/src/accounts.mjs'
