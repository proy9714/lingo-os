import { Link, type ErrorComponentProps } from "@tanstack/react-router";

import { Button, Panel, PanelTitle, Skeleton } from "./ui";

export function PageLoading() {
  return (
    <div aria-busy="true" aria-label="Loading" className="flex flex-col gap-4">
      <Skeleton className="h-40 rounded-[20px]" />
      <Skeleton className="h-64 rounded-[20px]" />
    </div>
  );
}

/** A page that failed (its file didn't load, or it hit a problem): say so, with a way on, instead of an empty screen. */
export function PageFailed({ error, reset }: ErrorComponentProps) {
  return (
    <Panel role="alert">
      <PanelTitle>This page didn't open</PanelTitle>
      <p className="text-sm text-ink-2">{error instanceof Error && error.message ? error.message : "Something went wrong."}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="primary" onClick={reset}>
          Try again
        </Button>
        <Button onClick={() => window.location.reload()}>Restart the app</Button>
      </div>
    </Panel>
  );
}

export function PageMissing() {
  return (
    <Panel>
      <PanelTitle>There's nothing here</PanelTitle>
      <Link to="/" className="font-semibold text-accent">
        Go to Today
      </Link>
    </Panel>
  );
}
