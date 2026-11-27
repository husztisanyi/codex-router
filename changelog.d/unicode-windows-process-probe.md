- **Windows process probes preserve Unicode paths.** PowerShell probe output is
  forced to UTF-8 before command-line and process identity checks, so a checkout
  under a path such as `AI használat` can prove and stop its own service tree.