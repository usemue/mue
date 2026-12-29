// Where a preview's open link sends a browser that is signed out (ADR 0022). Shown only once it is signed in, so it goes
// straight on to the preview.
import { useParams } from "@solidjs/router";
import { onMount } from "solid-js";

export function OpenPreview() {
  const params = useParams();
  onMount(() => location.replace(`/v1/previews/${params["id"]}/open`));
  return <div class="center muted" role="status">Opening the preview…</div>;
}
