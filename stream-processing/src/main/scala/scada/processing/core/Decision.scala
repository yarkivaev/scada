package scada.processing.core

import io.yarkivaev.segmentation.{SplitEntry, SplitPieces, TagDef, TaggedSegment, Tagging, Timestamp}
import cats.Monad
import cats.MonadThrow
import cats.syntax.all.*

/**
 * Operator response to a pending [[TaggedSegment]]. Smart object: the
 * decision knows how to apply itself to a [[Segments]] collection.
 *
 *   - `Resolve`: retag via [[Tagging]] cascade (path + next options);
 *   - `Split`:   replace the open segment with contiguous sub-segments;
 *   - `Skip`:    dismiss the pending prompt without touching storage.
 *
 * {{{
 * decision.applyTo(segments, tagDefs)
 * }}}
 */
enum Decision:
  case Resolve(machine: MachineId, start: Timestamp, tags: List[String], properties: Map[String, String])
  case ResolveRange(machine: MachineId, bounds: PhaseBounds, tags: List[String], properties: Map[String, String])
  case Split(machine: MachineId, start: Timestamp, entries: List[SplitEntry])
  case Skip(id: String)

  def machineId: Option[MachineId] = this match
    case Resolve(machine, _, _, _) => Some(machine)
    case ResolveRange(machine, _, _, _) => Some(machine)
    case Split(machine, _, _) => Some(machine)
    case Skip(_) => None

  def applyTo[F[_]: MonadThrow](segments: Segments[F]): F[Unit] =
    applyTo(segments, Nil)

  def applyTo[F[_]: MonadThrow](segments: Segments[F], tagDefs: List[TagDef], tagging: Tagging = Tagging()): F[Unit] = this match
    case Resolve(machine, start, tags, properties) =>
      segments.find(machine, start).flatMap:
        case None      => Monad[F].unit
        case Some(seg) => retag(segments, tagDefs, machine, tags, properties, seg, tagging)

    case ResolveRange(machine, bounds, tags, properties) =>
      segments.list(machine).flatMap(rows => bounds.unique(rows).liftTo[F]).flatMap(seg =>
        retag(segments, tagDefs, machine, tags, properties, seg, tagging))

    case Split(machine, start, entries) =>
      (segments.find(machine, start), segments.list(machine)).tupled.flatMap:
        case (None, _) => Monad[F].unit
        case (Some(seg), rows) =>
          val parent = SplitPieces.span(seg, rows, entries)
          try
            val written = SplitPieces.materialize(parent, entries)
            segments.replace(machine, parent.start, parent.end, written)
          catch
            case err: IllegalArgumentException => MonadThrow[F].raiseError(err)

    case Skip(_) => Monad[F].unit

  private def retag[F[_]](
      segments: Segments[F],
      tagDefs: List[TagDef],
      machine: MachineId,
      tags: List[String],
      properties: Map[String, String],
      seg: TaggedSegment,
      tagging: Tagging
  ): F[Unit] =
    val cascaded = tagging.resolve(tagDefs, seg.segment, tags)
    segments.resolve(machine, seg.segment, cascaded.tags, cascaded.options, properties)
