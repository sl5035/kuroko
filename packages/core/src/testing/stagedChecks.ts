import type { ConnectorSubject, RegisterTest } from "./connectorSuite"
import { check, checked, checkSame } from "./suiteBench"

/**
 * Registers the tests that a section of the recorded source switches on, each played on the responses staged in its section.
 * A test runs only where its section is declared: not every source can be brought to give what it needs.
 */
export function stagedChecks(test: RegisterTest, subject: ConnectorSubject): void {
  const { credential, refused, underPermitted } = subject.recorded

  if (credential !== undefined) {
    test("says of a credential the source takes who it acts as and what it offers to read", async () => {
      const result = await checked(subject, credential)
      check(result.problem === null, `the source takes the recorded credential, and the check says ${result.problem}`)
      check(result.missing.length === 0, `the check of a credential that passed names ${result.missing.length} missing permissions`)
      const actsAs = result.identity?.ref ?? "nobody"
      check(
        (result.identity?.ref ?? null) === (credential.identity?.ref ?? null),
        `the check says the credential acts as ${actsAs}, and the recorded source ${credential.identity?.ref ?? "nobody"}`
      )
      check(result.identity?.name === credential.identity?.name, `the check gives ${actsAs} another name than the recorded source does`)
      const offered = result.containers.map(({ id }) => id).sort()
      checkSame(offered, [...credential.containers].sort(), "the containers the check offers", "those of the recorded source")
    })
  }

  if (refused !== undefined) {
    test("answers that a credential the source refuses has failed, and does not throw", async () => {
      const result = await checked(subject, refused)
      check(result.problem === "auth_failed", `the source refuses the credential, and the check says ${result.problem ?? "it passed"}`)
      check(
        result.identity === null && result.missing.length === 0 && result.containers.length === 0,
        "the check of a refused credential names an identity, a permission or a container: the source said none"
      )
    })
  }

  if (underPermitted !== undefined) {
    test("names the permissions a credential lacks, as the source names them", async () => {
      const result = await checked(subject, underPermitted)
      check(result.problem === "forbidden", `the credential lacks a permission, and the check says ${result.problem ?? "it passed"}`)
      checkSame(
        [...result.missing].sort(),
        [...underPermitted.missing].sort(),
        "the permissions the check says are missing",
        "those of the recorded source"
      )
    })
  }
}
