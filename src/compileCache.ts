import * as nodeModule from 'module'

// Has Node keep the compiled code of the modules loaded from here on, for the next run to start faster. In the system's
// folder for temporary files; NODE_DISABLE_COMPILE_CACHE=1 turns it off. The command line imports this first.
nodeModule.enableCompileCache?.()
