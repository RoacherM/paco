// The welcome screen can render while the TUI still rejects submissions. Paco calls the
// autocomplete wrapper once on registration, then rebuilds it after bind()'s last await.
// The following frame therefore signals readiness for this particular session.
export default function (pi) {
  pi.on("session_start", ({ reason }, ctx) => {
    let registered = false;
    ctx.ui.addAutocompleteProvider(provider => {
      if (registered) ctx.ui.setStatus("test-ready", `ready-${reason}`);
      return provider;
    });
    registered = true;
  });
}
