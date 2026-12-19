import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";

/** The list reporter marks a skipped test with "-" and moves on. A skip that waits on a
 *  person (a login, another platform) should say so in the log, which is all CI leaves:
 *  this prints the reason under the test. */
export default class SkipReasons implements Reporter {
  printsToStdio(): boolean {
    return true;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status !== "skipped") return;
    const reason = test.annotations.find((annotation) => annotation.type === "skip")?.description;
    if (reason) process.stdout.write(`          skipped: ${reason}\n`);
  }
}
