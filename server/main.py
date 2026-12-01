import logging

from app.core.app import create_app

# Uvicorn configures only its own loggers (`uvicorn`, `uvicorn.error`,
# `uvicorn.access`, all with `propagate: False`), so without this every `app.*`
# record below WARNING is silently dropped. That hid the startup reconciliation
# summary — the one line that says how much work a restart put back in the
# queue — which is exactly what made "the server re-rendered everything again"
# impossible to diagnose from the log. The format matches uvicorn's so the
# streams read as one log.
logging.basicConfig(level=logging.INFO, format="%(levelname)s:     [%(name)s] %(message)s")

app = create_app()
