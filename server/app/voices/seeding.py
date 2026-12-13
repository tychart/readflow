"""One-time seeding of the bundled example voices into an account.

Suzy and Howard are copies, not shared built-ins: each account gets its own
folder so a voice can be renamed, re-recorded or deleted like any other. Seeding
therefore happens exactly once per account, tracked by `User.voices_seeded_at`.
A deleted example never comes back — that is the user's decision, not data loss
to repair.
"""

from __future__ import annotations

import asyncio

from app.core.ids import new_id
from app.core.time import utc_now
from app.db.models import User, Voice
from app.db.protocols import Database
from app.synthesis.catalog import capable_model_ids
from app.voices.metadata import voice_meta
from app.voices.store import VoiceStore
from app.voices.templates import VoiceTemplates


class VoiceSeeder:
    def __init__(
        self,
        database: Database,
        store: VoiceStore,
        templates: VoiceTemplates,
    ) -> None:
        self._database = database
        self._store = store
        self._templates = templates

    async def ensure_for_user(self, user: User) -> int:
        """Seed this account if it has never been seeded. Returns voices added."""
        async with self._database.transaction() as uow:
            stored = await uow.users.get(user.id)
            if stored is None or stored.voices_seeded_at is not None:
                return 0
            existing = await uow.voices.list(user.id)
        existing_seed_keys = {voice.seed_key for voice in existing if voice.seed_key}

        assigned = capable_model_ids()
        added = 0
        for template in self._templates.list_templates():
            if template.seed_key in existing_seed_keys:
                continue
            voice = Voice(
                id=new_id(),
                user_id=user.id,
                display_name=template.display_name,
                description=template.description,
                reference_text=template.reference_text,
                reference_audio_bytes=len(template.wav_bytes),
                reference_audio_seconds=template.duration_seconds,
                model_ids=assigned,
                seed_key=template.seed_key,
            )
            await asyncio.to_thread(
                self._store.write,
                user.id,
                voice.id,
                wav_bytes=template.wav_bytes,
                transcript=template.reference_text,
                meta=voice_meta(voice),
            )
            try:
                async with self._database.transaction() as uow:
                    await uow.voices.add(voice)
            except ValueError:
                # A concurrent seed won the unique (user_id, seed_key) race.
                await asyncio.to_thread(self._store.remove, user.id, voice.id)
                continue
            added += 1

        async with self._database.transaction() as uow:
            stored = await uow.users.get(user.id)
            if stored is not None and stored.voices_seeded_at is None:
                stored.voices_seeded_at = utc_now()
                await uow.users.save(stored)
        return added

    async def ensure_all_users(self) -> int:
        """Backfill accounts that predate the seed (or an interrupted seed)."""
        async with self._database.transaction() as uow:
            users = await uow.users.list()
        added = 0
        for user in users:
            added += await self.ensure_for_user(user)
        return added
