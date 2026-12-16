import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '~/lib/api';
import { useAuth } from '~/context/AuthContext';
import { useSocket, useSocketEvent } from '~/context/SocketContext';
import type { Message, MessageStatus } from '~/types';
import { makeMessageId, mergeMessages } from '~/utils/messages';
import { toast } from 'sonner';

const SEND_TIMEOUT_MS = 10_000;
const MESSAGE_PAGE_SIZE = 50;

type Pending = {
    text: string;
};

export const useConversation = (chatId: string) => {
    const { user } = useAuth();
    const { socket } = useSocket();

    const [messages, setMessages] = useState<Message[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [hasMore, setHasMore] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [partnerTyping, setPartnerTyping] = useState(false);
    const [uploads, setUploads] = useState<{ id: string; label: string }[]>([]);

    const pending = useRef(new Map<string, Pending>());
    const typingTimer = useRef<ReturnType<typeof setTimeout>>();
    const messagesRef = useRef<Message[]>([]);
    const loadingOlderRef = useRef(false);
    const hasMoreRef = useRef(true);
    const olderRequestRef = useRef(0);

    const activeChatRef = useRef(chatId);
    activeChatRef.current = chatId;

    messagesRef.current = messages;

    const me = user?._id ?? '';

    // Update the status of a message.
    const setStatus = useCallback(
        (id: string, status: MessageStatus, onlyIf?: MessageStatus[]) => {
            setMessages((prev) =>
                prev.map((message) =>
                    message._id === id &&
                    (!onlyIf || onlyIf.includes(message.status))
                        ? { ...message, status }
                        : message
                )
            );
        },
        []
    );

    // Tell the server that I have read the partner's messages.
    const reportRead = useCallback(
        (list: Message[]) => {
            const ids = list
                .filter((message) => message.sender !== me && message.status !== 'read')
                .map((message) => message._id);

            if (ids.length && socket && document.visibilityState === 'visible') {
                socket.emit('messages_read', {
                    chatId,
                    messageIds: ids,
                });
            }
        },
        [socket, chatId, me]
    );

    // Load the latest 50 messages.
    const load = useCallback(async () => {
        const { data } = await api.get(
            `/messages/${chatId}?limit=${MESSAGE_PAGE_SIZE}`
        );

        // Ignore a response from a chat that is no longer open.
        if (activeChatRef.current !== chatId) return;

        // Merge instead of replacing, so previously loaded pages stay available.
        setMessages((prev) =>
            mergeMessages(prev, data.messages as Message[])
        );

        hasMoreRef.current = Boolean(data.hasMore);
        setHasMore(Boolean(data.hasMore));

        reportRead(data.messages as Message[]);
    }, [chatId, reportRead]);

    // Load older messages when the reader reaches the top.
    const loadOlder = useCallback(async () => {
        if (loadingOlderRef.current || !hasMoreRef.current) {
            return false;
        }

        const oldestMessage = messagesRef.current.find(
            (message) =>
                message.status !== 'sending' &&
                message.status !== 'failed'
        );

        if (!oldestMessage) {
            hasMoreRef.current = false;
            setHasMore(false);
            return false;
        }

        loadingOlderRef.current = true;
        setLoadingOlder(true);

        const requestId = ++olderRequestRef.current;

        try {
            const { data } = await api.get(
                `/messages/${chatId}?limit=${MESSAGE_PAGE_SIZE}&before=${encodeURIComponent(oldestMessage._id)}`
            );

            // Ignore outdated responses.
            if (
                activeChatRef.current !== chatId ||
                olderRequestRef.current !== requestId
            ) {
                return false;
            }

            const olderMessages = data.messages as Message[];

            // mergeMessages sorts by date and prevents duplicate IDs.
            setMessages((prev) =>
                mergeMessages(prev, olderMessages)
            );

            hasMoreRef.current = Boolean(data.hasMore);
            setHasMore(Boolean(data.hasMore));

            reportRead(olderMessages);

            return olderMessages.length > 0;
        } catch (err) {
            if (
                activeChatRef.current === chatId &&
                olderRequestRef.current === requestId
            ) {
                toast.error(
                    errorMessage(err, 'Could not load older messages')
                );
            }

            return false;
        } finally {
            // Only the current request can change the loading state.
            if (olderRequestRef.current === requestId) {
                loadingOlderRef.current = false;
                setLoadingOlder(false);
            }
        }
    }, [chatId, reportRead]);

    // Load messages when a conversation opens.
    useEffect(() => {
        let cancelled = false;

        olderRequestRef.current++;
        loadingOlderRef.current = false;
        hasMoreRef.current = true;

        setLoadingOlder(false);
        setHasMore(true);
        setLoading(true);
        setError(null);
        setMessages([]);
        setPartnerTyping(false);

        load()
            .catch((err) => {
                if (!cancelled) {
                    setError(errorMessage(err, 'Could not load messages'));
                }
            })
            .finally(() => {
                if (!cancelled) {
                    setLoading(false);
                }
            });

        return () => {
            cancelled = true;
        };

        // The conversation should reload when its ID or socket availability changes.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [chatId, !!socket]);

    // Fetch missed messages after reconnecting.
    useEffect(() => {
        if (!socket) return;

        const onReconnect = () => {
            load().catch(() => {});
        };

        socket.io.on('reconnect', onReconnect);

        return () => {
            socket.io.off('reconnect', onReconnect);
        };
    }, [socket, load]);

    // Mark messages as read when returning to the browser tab.
    useEffect(() => {
        const onVisible = () => {
            reportRead(messagesRef.current);
        };

        document.addEventListener('visibilitychange', onVisible);

        return () => {
            document.removeEventListener('visibilitychange', onVisible);
        };
    }, [reportRead]);

    // Handle confirmation of my sent messages.
    useSocketEvent<Message>('messageSent', (msg) => {
        if (msg.chat !== chatId) return;

        pending.current.delete(msg._id);

        setMessages((prev) => mergeMessages(prev, [msg]));
    });

    // Receive new messages in real time.
    useSocketEvent<Message>('newMessageReceived', (msg) => {
        if (msg.chat !== chatId) return;

        setMessages((prev) => mergeMessages(prev, [msg]));
        setPartnerTyping(false);
    });

    // Update message delivery and read status.
    useSocketEvent<{
        chatId: string;
        messageIds: string[];
        status: MessageStatus;
    }>('messages_status', (event) => {
        if (event.chatId !== chatId) return;

        setMessages((prev) =>
            mergeMessages(
                prev,
                prev
                    .filter((message) =>
                        event.messageIds.includes(message._id)
                    )
                    .map((message) => ({
                        ...message,
                        status: event.status,
                    }))
            )
        );
    });

    // Show when the other person is typing.
    useSocketEvent<{ chatId: string; senderId: string }>(
        'typing',
        (event) => {
            if (event.chatId !== chatId || event.senderId === me) return;

            setPartnerTyping(true);

            clearTimeout(typingTimer.current);

            typingTimer.current = setTimeout(() => {
                setPartnerTyping(false);
            }, 6000);
        }
    );

    useSocketEvent<{ chatId: string }>('stopTyping', (event) => {
        if (event.chatId === chatId) {
            setPartnerTyping(false);
        }
    });

    useEffect(() => {
        return () => clearTimeout(typingTimer.current);
    }, []);

    // Send a text message.
    const emitText = useCallback(
        (id: string, text: string) => {
            if (!socket) {
                setStatus(id, 'failed');
                return;
            }

            socket
                .timeout(SEND_TIMEOUT_MS)
                .emit(
                    'newMessage',
                    { chatId, message: text, _id: id },
                    (err: Error | null, response?: { ok: boolean }) => {
                        if (err || !response?.ok) {
                            setStatus(id, 'failed', ['sending']);
                        }
                    }
                );
        },
        [socket, chatId, setStatus]
    );

    // Send a new message immediately.
    const send = useCallback(
        (text: string) => {
            const content = text.trim();

            if (!content) return;

            const id = makeMessageId();

            const newMessage: Message = {
                _id: id,
                chat: chatId,
                sender: me,
                content,
                status: 'sending',
                createdAt: new Date().toISOString(),
            };

            // Show the message before the server responds.
            setMessages((prev) =>
                mergeMessages(prev, [newMessage])
            );

            pending.current.set(id, { text: content });

            emitText(id, content);

            clearTimeout(typingTimer.current);

            socket?.emit('stopTyping', { chatId });
        },
        [chatId, me, socket, emitText]
    );

    // Retry a failed message.
    const retry = useCallback(
        (id: string) => {
            const message = pending.current.get(id);

            if (!message) return;

            setStatus(id, 'sending');

            emitText(id, message.text);
        },
        [setStatus, emitText]
    );

    // Send files, images and voice notes.
    const sendFiles = useCallback(
        async (files: File[] | Blob, type: string) => {
            const list = Array.isArray(files) ? files : [files];

            if (!list.length) return;

            if (Array.isArray(files) && files.length > 5) {
                toast.info(`You can only send up to 5 ${type} at a time.`);
                return;
            }

            const form = new FormData();

            form.append('chatId', chatId);

            if (Array.isArray(files)) {
                files.forEach((file) => form.append('files', file));
            } else {
                const mime = (files.type || 'audio/webm').split(';')[0];

                const ext = mime.includes('mp4')
                    ? 'm4a'
                    : mime.includes('ogg')
                        ? 'ogg'
                        : mime.includes('wav')
                            ? 'wav'
                            : 'webm';

                form.append('files', files, `${type}_${Date.now()}.${ext}`);
            }

            const uploadId = `upload-${Date.now()}-${Math.random()
                .toString(36)
                .slice(2)}`;

            const label =
                type === 'audio'
                    ? 'voice message'
                    : `${list.length} ${type.toLowerCase().replace(/s$/, '')}${list.length > 1 ? 's' : ''}`;

            setUploads((prev) => [...prev, { id: uploadId, label }]);

            try {
                const { data } = await api.post(
                    '/messages/attachments',
                    form,
                    { timeout: 120_000 }
                );

                setMessages((prev) =>
                    mergeMessages(prev, [data.message])
                );
            } catch (err) {
                toast.error(errorMessage(err, `Failed to send ${type}`));
            } finally {
                setUploads((prev) =>
                    prev.filter((upload) => upload.id !== uploadId)
                );
            }
        },
        [chatId]
    );

    // Tell the other person when I am typing.
    const lastTypingSent = useRef(0);
    const stopTimer = useRef<ReturnType<typeof setTimeout>>();

    const notifyTyping = useCallback(() => {
        const now = Date.now();

        if (now - lastTypingSent.current > 2500) {
            lastTypingSent.current = now;
            socket?.emit('typing', { chatId });
        }

        clearTimeout(stopTimer.current);

        stopTimer.current = setTimeout(() => {
            lastTypingSent.current = 0;
            socket?.emit('stopTyping', { chatId });
        }, 2000);
    }, [socket, chatId]);

    useEffect(() => {
        return () => clearTimeout(stopTimer.current);
    }, [chatId]);

    return {
        messages,
        uploads,
        loading,
        loadingOlder,
        hasMore,
        error,
        partnerTyping,
        send,
        sendFiles,
        retry,
        notifyTyping,
        loadOlder,
    };
};