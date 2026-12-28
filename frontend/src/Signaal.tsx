/** A Signaal the Oordeel rests on: as a chip under a thema, or inside older prose that quotes its raw
 * id. Hover or keyboard focus explains it; a click opens it in the Dossier. */

import { Tooltip } from "@base-ui/react/tooltip";
import { useId } from "react";

import type { CitedFlag } from "./api";
import { FlagGlyph } from "./FlagGlyph";
import { href } from "./route";

const CLASS_LABEL: Record<CitedFlag["class"], string> = { pro: "Pluspunt", con: "Minpunt", risk: "Risico" };

type SignaalProps = { flag: CitedFlag; fundaId: string; onShowFlag: (flagId: string) => void };

export function SignaalChip(props: SignaalProps) {
  return (
    <SignaalLink {...props} className="signaal-chip">
      <FlagGlyph flagClass={props.flag.class} />
      {props.flag.title}
    </SignaalLink>
  );
}

function SignaalLink({
  flag,
  fundaId,
  onShowFlag,
  className,
  children,
}: SignaalProps & { className: string; children: React.ReactNode }) {
  const description = useId();
  const explanation = flag.explanation ?? "Deze regel bestaat niet meer, dus er is geen uitleg.";
  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={150}
        render={
          <a
            className={className}
            href={href({ view: "dossier", fundaId })}
            aria-describedby={description}
            onClick={() => onShowFlag(flag.id)}
          />
        }
      >
        {children}
      </Tooltip.Trigger>
      <span id={description} hidden>
        {CLASS_LABEL[flag.class]}. {explanation}
      </span>
      <Tooltip.Portal>
        <Tooltip.Positioner className="tooltip-positioner" side="bottom" sideOffset={8} collisionPadding={12}>
          <Tooltip.Popup className="tooltip">
            <strong>{CLASS_LABEL[flag.class]}</strong>
            {explanation}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Model-written text with each raw Signaal id ("vlag damp_or_mould_visible") shown as that Signaal.
 * Oordelen from before the thema's quote ids; newer ones should not. */
export function SignaalText({ text, flags, ...rest }: Omit<SignaalProps, "flag"> & { text: string; flags: CitedFlag[] }) {
  // Longest first, so an id with a subject ("commute_too_long:Werk") wins over one it starts with.
  const byId = new Map(flags.filter((flag) => flag.id.includes("_")).map((flag) => [flag.id, flag]));
  if (byId.size === 0) return text;
  const ids = [...byId.keys()].sort((a, b) => b.length - a.length).map(escaped);
  // The word "vlag" or "con-flag" in front goes with the id; the odd parts of the split are the ids.
  const pattern = new RegExp(`(?:(?<!\\w)(?:\\w+-)?(?:flag|vlag)(?:s|gen)?:?\\s+)?(?<!\\w)(${ids.join("|")})(?!\\w)`, "gi");
  return text.split(pattern).map((part, index) => {
    const flag = index % 2 === 1 ? byId.get(part) : undefined;
    return flag ? (
      <SignaalLink key={index} flag={flag} {...rest} className="signaal-inline">
        {flag.title}
      </SignaalLink>
    ) : (
      part
    );
  });
}
