/**
 * Sign-in button (T12b): paired with an amber "Sign-in needed" badge by the
 * caller when background monitoring could not open a connection because the
 * server asked an interactive question. Starts an interactive connection
 * (the prompt dialog may appear).
 */
import { useState } from "react";
import { api, toMeridianError } from "../../api/client";
import { Button } from "../ui/Button";

export function SignInControl({
  serverId,
  size = "sm",
}: {
  serverId: string;
  size?: "sm" | "md";
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await api.authSignIn(serverId);
    } catch (err) {
      setError(toMeridianError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="needs-sign-in" data-testid={`needs-sign-in-${serverId}`}>
      <Button
        size={size}
        variant="secondary"
        loading={busy}
        disabled={busy}
        onClick={() => void signIn()}
        data-testid={`sign-in-${serverId}`}
      >
        Sign in
      </Button>
      {error && (
        <span className="needs-sign-in__error" role="alert">
          {" "}
          {error}
        </span>
      )}
    </span>
  );
}
