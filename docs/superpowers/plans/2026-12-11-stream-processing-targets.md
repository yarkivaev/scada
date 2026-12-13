# Stream processing targets implementation plan

> Execute the approved design in the isolated Core and Sokol worktrees and preserve the existing phase task identity.

**Goal.** Run independently assigned processing targets with recoverable state and make the furnace alert lifecycle the second target.

**Architecture.** Core owns a versioned worker contract, checkpoint fencing and confirmed delivery of a durable outbox. Plant rules and result formats are supplied by the processor. The phase adapter keeps canonical segment operations, and the old Supervisor launch configuration remains readable during migration.

For new processors the ownership record belongs to the target and binds the generation to one run. State is scoped to the run. A later generation can select another run without deleting the earlier checkpoint. The processor suppresses repeated inputs within its configured replay window. Consumers of the outbox deduplicate by output ID and compare immutable content across generations.

- Add failing tests in `test/application/streamProcessing/testStreamProcessor.js` for acknowledgement boundaries, takeover, stable publication IDs, duplicate input and target/version isolation. Add the file to `make test-fast`.
- Implement `createStreamProcessor` in `src/application/streamProcessing` and move the common etcd checkpoint implementation behind its public package entry point. Inject phase-specific evidence through the existing segment compatibility adapter. Preserve legacy checkpoint keys and routes.
- Resolve the neutral phase launch variables before loading the existing Scala processor. Test old and new spellings and reject conflicting configuration. Retain the existing persisted task identity.
- Add a Sokol rehearsal alert target with explicit configurations for its conditions and output route. Test one opening, one closing, and fenced recovery through the common contract. Keep the deployed image and package pins.
- Run `make test-fast` locally and verify exact commits through `make test-deep` on the dedicated GitLab VM. No production deployment.
