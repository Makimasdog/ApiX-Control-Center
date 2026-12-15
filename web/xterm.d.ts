// Same-origin ESM aliases served by static-files.mjs, including under Electron CSP.
declare module '*/xterm.mjs' { export {Terminal} from '@xterm/xterm'; }
declare module '*/addon-fit.mjs' { export {FitAddon} from '@xterm/addon-fit'; }
