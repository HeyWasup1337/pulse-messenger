"""Pushing events to users' sockets from anywhere (views, consumers, background jobs)."""
from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer


def user_group(user_id):
    return f"user.{user_id}"


async def abroadcast(user_ids, payload):
    layer = get_channel_layer()
    event = {"type": "chat.event", "payload": payload}
    for uid in set(user_ids):
        await layer.group_send(user_group(uid), event)


def broadcast(user_ids, payload):
    async_to_sync(abroadcast)(user_ids, payload)


def conversation_changed(user_ids, conversation_id):
    """Members, title or roles changed: clients refetch the conversation, consumers drop caches."""
    broadcast(user_ids, {"type": "conversation.update", "conversation": conversation_id})


def conversation_removed(user_ids, conversation_id):
    broadcast(user_ids, {"type": "conversation.removed", "conversation": conversation_id})
