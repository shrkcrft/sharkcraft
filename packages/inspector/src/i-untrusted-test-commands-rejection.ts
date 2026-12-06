/** One `testCommands` an untrusted plane offered and the merge refused. */
export interface IUntrustedTestCommandsRejection {
  /** The pack that carried it. */
  readonly packageName: string;
  /** Where in the pack: `manifest.testCommands`, `contributions.testCommandFiles`, … */
  readonly where: string;
  readonly reason: string;
}
