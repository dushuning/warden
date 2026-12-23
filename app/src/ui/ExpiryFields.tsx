// Share expiry validation between issuance and renewal so neither silently turns bad input into permanent access.
import { tokenMessages as m } from "../lib/messages";
import { Field, Input } from "./Input";
import { Select } from "./Select";
const MINUTE_MS = 60_000;
const MAX_MINUTES = 3650 * 24 * 60;
export function expiryRequest(
  selection: string,
  minutes: string,
  now = Date.now(),
): { days: number | null; at?: string } {
  if (selection === "0") return { days: null };
  if (selection === "30" || selection === "90")
    return { days: Number(selection) };
  if (selection !== "duration") throw new Error(m.expiryInvalid);
  const n = Number(minutes);
  if (!Number.isInteger(n) || n < 1 || n > MAX_MINUTES)
    throw new Error(m.expiryInvalid);
  return { days: null, at: new Date(now + n * MINUTE_MS).toISOString() };
}
export function ExpiryFields(props: {
  selection: string;
  minutes: string;
  disabled: boolean;
  hint: string;
  onSelection: (v: string) => void;
  onMinutes: (v: string) => void;
}) {
  return (
    <>
      <Field label={m.expiryLabel} hint={props.hint}>
        <Select
          required
          disabled={props.disabled}
          items={[...m.expiryItems]}
          value={props.selection}
          onChange={(v) => v && props.onSelection(v)}
          placeholder={m.expiryLabel}
          widthClass="w-44"
        />
      </Field>
      {() =>
        props.selection === "duration" ? (
          <Field label={m.durationMinutes} hint={m.durationHint}>
            <Input
              label={m.durationMinutes}
              disabled={props.disabled}
              value={props.minutes}
              onChange={props.onMinutes}
            />
          </Field>
        ) : null
      }
    </>
  );
}
