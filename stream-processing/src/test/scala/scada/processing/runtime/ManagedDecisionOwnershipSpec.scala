package scada.processing.runtime

import cats.effect.{IO, Ref}
import munit.CatsEffectSuite

final class ManagedDecisionOwnershipSpec extends CatsEffectSuite:
  test("a managed decision signals retry until the local writer acquires the lease"):
    for
      applied <- Ref.of[IO, Int](0)
      before <- ProcessingApplication.applyOwnedDecision(false, true, "fixture")(applied.update(_ + 1)).attempt
      _ = assert(before.isLeft)
      legacy <- ProcessingApplication.applyOwnedDecision(false, false, "fixture")(applied.update(_ + 1)).attempt
      _ = assert(legacy.isRight)
      skipped <- applied.get
      _ = assertEquals(skipped, 0)
      _ <- ProcessingApplication.applyOwnedDecision(true, true, "fixture")(applied.update(_ + 1))
      written <- applied.get
    yield assertEquals(written, 1)
