import type { ContentLookup } from "../types.ts";
import type { NotificationCursor } from "../../functions/public-api.ts";
import type { AuthenticatedCommunityContext } from "./CommunityProvider.tsx";
interface AccountFeedProps { contentLookup: ContentLookup; onClose: () => void; }
import { ChatCircleDots } from "@phosphor-icons/react/ChatCircleDots";
import { BellRinging } from "@phosphor-icons/react/BellRinging";
import { Avatar } from "./Avatar.tsx";
import { useCommunity } from "./CommunityProvider.tsx";
import {
  cachedMyComments,
  cachedMyReplies,
  cachedReceivedComments,
  commentLinkProps,
  contentMeta,
  loadMoreMyReplies,
  loadMoreReceivedComments,
  loadMyComments,
  loadMyReplies,
  loadReceivedComments,
} from "./accountData.ts";
import { formatCommunityTime } from "./api.ts";
import { useCallback, useEffect, useState } from "react";

export function MyMessages({ contentLookup, onClose }: AccountFeedProps) {
  const { viewer } = useCommunity() as AuthenticatedCommunityContext;
  const cached = cachedMyComments(viewer.id);
  const [state, setState] = useState({ loading: !cached, error: "", comments: cached || [] });
  const load = useCallback((refresh: boolean) => {
    let alive = true;
    loadMyComments(viewer.id, refresh)
      .then((comments) => {
        if (alive) setState({ loading: false, error: "", comments });
      })
      .catch((error) => {
        if (!alive) return;
        setState((current) => current.comments.length
          ? { ...current, loading: false, error: "" }
          : { loading: false, error: (error as Error).message, comments: [] });
      });
    return () => { alive = false; };
  }, [viewer.id]);
  useEffect(() => load(false), [load]);
  const retry = () => {
    setState((current) => ({ ...current, loading: true, error: "" }));
    load(true);
  };
  if (state.loading) return <div className="community-skeleton" aria-label="正在读取我的消息"><i /><i /><i /></div>;
  if (state.error) return <p className="community-inline-error" role="alert">{state.error}<button type="button" onClick={retry}>重试</button></p>;
  if (!state.comments.length) return <div className="account-empty"><ChatCircleDots size={30} weight="duotone" /><p>还没有发表过评论或回复。</p></div>;
  return (
    <div className="account-comment-list">
      {state.comments.map((comment) => {
        const meta = contentMeta(comment, contentLookup);
        const deleted = comment.status === "deleted";
        const isReply = Boolean(comment.parentId);
        return (
          <a key={comment.id} {...commentLinkProps(comment, onClose)}>
            <div className="account-message-heading">
              <em>
                {meta.section} ·《{meta.title}》
              </em>
              <b className={`account-message-kind${isReply ? " is-reply" : ""}`}>
                {isReply && (
                  <Avatar
                    user={comment.replyToUser || { nickname: comment.replyTo || "该用户" }}
                    size="small"
                    className="account-message-target-avatar"
                  />
                )}
                {isReply ? `回复 @${comment.replyTo || "该用户"}` : "评论"}
              </b>
            </div>
            <span className="account-message-body">
              {deleted && comment.body === "[已删除]" ? "这条旧消息的原文已不可恢复。" : comment.body}
            </span>
            <small>
              {formatCommunityTime(comment.createdAt)}
              <b className={`comment-state comment-state--${comment.status}`}>
                {comment.status === "published" ? "公开" : comment.status === "hidden" ? "已隐藏" : "已删除"}
              </b>
            </small>
          </a>
        );
      })}
    </div>
  );
}

export function MyReplies({ contentLookup, onClose }: AccountFeedProps) {
  const { viewer, markReplyRead } = useCommunity() as AuthenticatedCommunityContext;
  const cached = cachedMyReplies(viewer.id);
  const [state, setState] = useState<{
    loading: boolean;
    loadingMore: boolean;
    error: string;
    loadMoreError: string;
    replies: NonNullable<typeof cached>["items"];
    hasMore: boolean;
    nextCursor: NotificationCursor | null;
  }>({
    loading: !cached,
    loadingMore: false,
    error: "",
    loadMoreError: "",
    replies: cached?.items || [],
    hasMore: Boolean(cached?.hasMore && cached?.nextCursor),
    nextCursor: cached?.nextCursor ?? null,
  });
  const load = useCallback((refresh: boolean) => {
    let alive = true;
    loadMyReplies(viewer.id, refresh)
      .then((feed) => {
        if (!alive) return;
        setState({
          loading: false,
          loadingMore: false,
          error: "",
          loadMoreError: "",
          replies: feed.items,
          hasMore: Boolean(feed.hasMore && feed.nextCursor),
          nextCursor: feed.nextCursor ?? null,
        });
      })
      .catch((error) => {
        if (!alive) return;
        setState((current) => current.replies.length
          ? { ...current, loading: false, error: "" }
          : { loading: false, loadingMore: false, error: (error as Error).message, loadMoreError: "", replies: [], hasMore: false, nextCursor: null });
      });
    return () => { alive = false; };
  }, [viewer.id]);
  useEffect(() => load(false), [load]);
  const retry = () => {
    setState((current) => ({ ...current, loading: true, error: "" }));
    load(true);
  };
  const loadMore = () => {
    if (state.loadingMore || !state.nextCursor) return;
    setState((current) => ({ ...current, loadingMore: true, loadMoreError: "" }));
    loadMoreMyReplies(viewer.id, state.nextCursor)
      .then((feed) => {
        setState({
          loading: false,
          loadingMore: false,
          error: "",
          loadMoreError: "",
          replies: feed.items,
          hasMore: Boolean(feed.hasMore && feed.nextCursor),
          nextCursor: feed.nextCursor ?? null,
        });
      })
      .catch((error) => {
        setState((current) => ({ ...current, loadingMore: false, loadMoreError: (error as Error).message }));
      });
  };
  if (state.loading) return <div className="community-skeleton" aria-label="正在读取收到的回复"><i /><i /><i /></div>;
  if (state.error) return <p className="community-inline-error" role="alert">{state.error}<button type="button" onClick={retry}>重试</button></p>;
  if (!state.replies.length) return <div className="account-empty"><BellRinging size={30} weight="duotone" /><p>还没有收到回复。</p></div>;
  return (
    <div className="account-reply-list">
      {state.replies.map((reply) => {
        const meta = contentMeta(reply, contentLookup);
        return (
          <a
            className={reply.unread ? "is-unread" : ""}
            key={reply.id}
            {...commentLinkProps(reply, onClose, markReplyRead)}
          >
            <Avatar user={reply.author} size="small" />
            <div>
              <header>
                <strong>{reply.author.nickname}</strong>
                <span>回复了你</span>
                {reply.unread && <i>新消息</i>}
              </header>
              <em>
                {meta.section} ·《{meta.title}》
              </em>
              <p className="account-message-body">{reply.body}</p>
              {reply.repliedToBody && <blockquote>你的评论：{reply.repliedToBody}</blockquote>}
              <small>{formatCommunityTime(reply.createdAt)}</small>
            </div>
          </a>
        );
      })}
      {state.loadMoreError && <p className="community-inline-error" role="alert">{state.loadMoreError}</p>}
      {state.hasMore && (
        <button className="account-feed-more" type="button" onClick={loadMore} disabled={state.loadingMore}>
          {state.loadingMore ? "加载中…" : "加载更多"}
        </button>
      )}
    </div>
  );
}

export function ReceivedComments({ contentLookup, onClose }: AccountFeedProps) {
  const { viewer, markAdminCommentRead } = useCommunity() as AuthenticatedCommunityContext;
  const cached = cachedReceivedComments(viewer.id);
  const [state, setState] = useState<{
    loading: boolean;
    loadingMore: boolean;
    error: string;
    loadMoreError: string;
    comments: NonNullable<typeof cached>["items"];
    hasMore: boolean;
    nextCursor: NotificationCursor | null;
  }>({
    loading: !cached,
    loadingMore: false,
    error: "",
    loadMoreError: "",
    comments: cached?.items || [],
    hasMore: Boolean(cached?.hasMore && cached?.nextCursor),
    nextCursor: cached?.nextCursor ?? null,
  });
  const load = useCallback((refresh: boolean) => {
    let alive = true;
    loadReceivedComments(viewer.id, refresh)
      .then((feed) => {
        if (!alive) return;
        setState({
          loading: false,
          loadingMore: false,
          error: "",
          loadMoreError: "",
          comments: feed.items,
          hasMore: Boolean(feed.hasMore && feed.nextCursor),
          nextCursor: feed.nextCursor ?? null,
        });
      })
      .catch((error) => {
        if (!alive) return;
        setState((current) => current.comments.length
          ? { ...current, loading: false, error: "" }
          : { loading: false, loadingMore: false, error: (error as Error).message, loadMoreError: "", comments: [], hasMore: false, nextCursor: null });
      });
    return () => { alive = false; };
  }, [viewer.id]);
  useEffect(() => load(false), [load]);
  const retry = () => {
    setState((current) => ({ ...current, loading: true, error: "" }));
    load(true);
  };
  const loadMore = () => {
    if (state.loadingMore || !state.nextCursor) return;
    setState((current) => ({ ...current, loadingMore: true, loadMoreError: "" }));
    loadMoreReceivedComments(viewer.id, state.nextCursor)
      .then((feed) => {
        setState({
          loading: false,
          loadingMore: false,
          error: "",
          loadMoreError: "",
          comments: feed.items,
          hasMore: Boolean(feed.hasMore && feed.nextCursor),
          nextCursor: feed.nextCursor ?? null,
        });
      })
      .catch((error) => {
        setState((current) => ({ ...current, loadingMore: false, loadMoreError: (error as Error).message }));
      });
  };
  if (state.loading) return <div className="community-skeleton" aria-label="正在读取收到的评论"><i /><i /><i /></div>;
  if (state.error) return <p className="community-inline-error" role="alert">{state.error}<button type="button" onClick={retry}>重试</button></p>;
  if (!state.comments.length) return <div className="account-empty"><ChatCircleDots size={30} weight="duotone" /><p>还没有收到评论。</p></div>;
  return (
    <div className="account-reply-list account-received-list">
      {state.comments.map((comment) => {
        const meta = contentMeta(comment, contentLookup);
        return (
          <a
            className={comment.unread ? "is-unread" : ""}
            key={comment.id}
            {...commentLinkProps(comment, onClose, markAdminCommentRead)}
          >
            <Avatar user={comment.author} size="small" />
            <div>
              <header>
                <strong>{comment.author.nickname}</strong>
                <span>留下了评论</span>
                {comment.unread && <i>新评论</i>}
              </header>
              <em>
                {meta.section} ·《{meta.title}》
              </em>
              <p className="account-message-body">{comment.body}</p>
              <small>{formatCommunityTime(comment.createdAt)}</small>
            </div>
          </a>
        );
      })}
      {state.loadMoreError && <p className="community-inline-error" role="alert">{state.loadMoreError}</p>}
      {state.hasMore && (
        <button className="account-feed-more" type="button" onClick={loadMore} disabled={state.loadingMore}>
          {state.loadingMore ? "加载中…" : "加载更多"}
        </button>
      )}
    </div>
  );
}
