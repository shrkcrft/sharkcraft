/**
 * The most bytes (UTF-8) one rendered test command's `argv` may hold, each
 * element counted with one separator. 30 000 is below the 32 767-character
 * Windows command line and far below the POSIX limits (`ARG_MAX` is about 1 MiB
 * on macOS and 2 MiB on Linux, with 128 KiB per argument, and it also counts the
 * environment): a conservative bound that leaves room for those, not a
 * guarantee for every host. A selection that needs
 * more takes the project-scope template; with none, the project is
 * `uncommanded` (`no-project-template`). A list is never cut to fit.
 */
export const MAX_TEST_COMMAND_ARGV_BYTES = 30_000;
