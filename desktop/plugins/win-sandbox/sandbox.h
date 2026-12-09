#ifndef CGS_PLUGIN_SANDBOX_H
#define CGS_PLUGIN_SANDBOX_H

#include <windows.h>

/* The Windows SDK labels these app-package policy values as reserved. */
#ifndef PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY
#define PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY ProcThreadAttributeValue(15, FALSE, TRUE, FALSE)
#endif
#ifndef PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT
#define PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT 0x1
#endif

DWORD prepare_sandbox_files(PSID sid, PCWSTR bun, PCWSTR runtime, PCWSTR plugin, PCWSTR data);
PCWSTR sandbox_failed_path(void);

#endif
