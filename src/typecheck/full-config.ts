/**
 * The configuration of pyright for the type check of Full Python (`pyrightconfig.json`): basedpyright's
 * `standard` mode, which every finding of the check is a warning of, with the rules that report
 * correct programs switched off:
 *
 * - Pyodide provides packages that typeshed has no stubs for, and the modules of Source Academy have
 *   stubs only where a description exists: an import that cannot be resolved is not a mistake.
 * - A name can be defined again (`filter`, a function twice): a redeclaration is not a mistake.
 */
export const FULL_PYTHON_CONFIG = {
  typeCheckingMode: "standard",
  pythonVersion: "3.13",
  reportMissingImports: "none",
  reportMissingModuleSource: "none",
  reportRedeclaration: "none",
} as const;
