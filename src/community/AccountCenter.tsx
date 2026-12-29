import type { ChangeEvent, FormEvent } from "react";
import type { ContentSearchEntry } from "../types.ts";
import type { AuthenticatedCommunityContext } from "./CommunityProvider.tsx";
import type { AvatarCropState } from "./AvatarCropper.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { At } from "@phosphor-icons/react/At";
import { Camera } from "@phosphor-icons/react/Camera";
import { SignOut } from "@phosphor-icons/react/SignOut";
import { UserCircle } from "@phosphor-icons/react/UserCircle";
import { Avatar } from "./Avatar.tsx";
import { AVATAR_MAX_BYTES, api, compressAvatar, validateAvatarFile } from "./api.ts";
import { useCommunity } from "./CommunityProvider.tsx";
import { clearFailedContentRequests, loadSearchIndex, siteConfig } from "../content/index.ts";
import { getEnabledCollectionTypes } from "../sectionAvailability.ts";
import { invalidateAccountData, loadMyComments, loadMyReplies, loadReceivedComments } from "./accountData.ts";
import { MyMessages, MyReplies, ReceivedComments } from "./AccountFeeds.tsx";
import { AvatarCropper } from "./AvatarCropper.tsx";

const enabledContentTypes = getEnabledCollectionTypes(siteConfig);

export function AccountCenter({ onClose }: { onClose: () => void }) {
  const { viewer, logout, updateViewer } = useCommunity() as AuthenticatedCommunityContext;
  const adminTabs = viewer.role === "admin";
  const [tab, setTab] = useState("profile");
  const [nickname, setNickname] = useState(viewer.nickname);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [crop, setCrop] = useState<AvatarCropState | null>(null);
  const [titleIndex, setTitleIndex] = useState<{ items: readonly ContentSearchEntry[] | null; loading: boolean; error: boolean }>({ items: null, loading: false, error: false });
  const [titleIndexAttempt, setTitleIndexAttempt] = useState(0);
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const needsContentTitles = tab !== "profile";
  const contentLookup = useMemo(
    () => new Map((titleIndex.items || []).map((entry) => [`${entry.type}:${entry.key}`, entry])),
    [titleIndex.items],
  );
  useEffect(() => {
    loadMyComments(viewer.id, true).catch(() => {});
    loadMyReplies(viewer.id, true).catch(() => {});
    if (adminTabs) loadReceivedComments(viewer.id, true).catch(() => {});
  }, [adminTabs, viewer.id]);
  useEffect(() => {
    if (!needsContentTitles || titleIndex.items !== null) return undefined;
    let active = true;
    setTitleIndex((current) => ({ ...current, loading: true, error: false }));
    loadSearchIndex(enabledContentTypes).then((items) => {
      if (active) setTitleIndex({ items, loading: false, error: false });
    }).catch(() => {
      if (active) setTitleIndex({ items: null, loading: false, error: true });
    });
    return () => { active = false; };
  }, [needsContentTitles, titleIndex.items, titleIndexAttempt]);
  useEffect(() => () => { if (crop?.url) URL.revokeObjectURL(crop.url); }, [crop?.url]);
  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedNickname = nickname.trim().replace(/\s+/gu, " ");
    if (normalizedNickname.length < 1 || normalizedNickname.length > 10 || !/^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*$/u.test(normalizedNickname)) {
      setMessage("昵称需为 1–10 个字符，可由任意语言的文字、字母或数字组成。");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const result = await api("/me", { method: "PATCH", body: { nickname } });
      invalidateAccountData();
      updateViewer(result.user);
      setMessage("昵称已更新。");
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const chooseAvatar = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      await validateAvatarFile(file);
    } catch (error) {
      setMessage((error as Error).message);
      return;
    }
    setMessage("");
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      const aspect = image.naturalWidth / image.naturalHeight;
      const stageAspect = Math.min(1.5, Math.max(.72, aspect));
      const stageHeight = 1 / stageAspect;
      const scale = Math.min(1 / image.naturalWidth, stageHeight / image.naturalHeight);
      const imageWidth = image.naturalWidth * scale;
      const imageHeight = image.naturalHeight * scale;
      const size = Math.min(imageWidth, imageHeight);
      setCrop({ file, url, width: image.naturalWidth, height: image.naturalHeight, rotation: 0, stageAspect, cropX: (1 - size) / 2, cropY: (stageHeight - size) / 2, cropSize: size });
    };
    image.onerror = () => { URL.revokeObjectURL(url); setMessage("无法读取这张图片，请换一张重试。"); };
    image.src = url;
  };
  const applyCrop = async () => {
    if (!crop) return;
    setBusy(true);
    setMessage("");
    try {
      const blob = await compressAvatar(crop.file, crop);
      if (blob.type !== "image/webp" || !blob.size || blob.size > AVATAR_MAX_BYTES) {
        throw new Error("头像处理结果无效或超过 100 KB，请换一张图片重试。");
      }
      const result = await api("/me/avatar", { method: "POST", body: blob, headers: { "Content-Type": blob.type } });
      invalidateAccountData();
      updateViewer(result.user);
      setMessage("头像已更新。");
      setCrop(null);
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const signOut = async () => {
    setBusy(true);
    try { await logout(); onClose(); } finally { setBusy(false); }
  };
  const centerBody = (
    <>
      {crop && (
        <AvatarCropper crop={crop} onChange={setCrop} onCancel={() => setCrop(null)} onApply={applyCrop} busy={busy} />
      )}
      {!crop && (
        <>
          <div
            className={`account-mode-tabs account-mode-tabs--center${adminTabs ? " account-mode-tabs--admin" : ""}`}
            data-active={tab}
            role="tablist"
            aria-label="个人中心"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "profile"}
              className={tab === "profile" ? "active" : ""}
              onClick={() => setTab("profile")}
            >
              个人资料
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "comments"}
              className={tab === "comments" ? "active" : ""}
              onClick={() => setTab("comments")}
            >
              我的消息
            </button>
            {adminTabs && (
              <button
                type="button"
                role="tab"
                aria-selected={tab === "received"}
                className={tab === "received" ? "active" : ""}
                onClick={() => setTab("received")}
              >
                <span>收到评论</span>
                {viewer.unreadAdminComments > 0 && (
                  <em>{viewer.unreadAdminComments > 99 ? "99+" : viewer.unreadAdminComments}</em>
                )}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={tab === "replies"}
              className={tab === "replies" ? "active" : ""}
              onClick={() => setTab("replies")}
            >
              <span>收到回复</span>
              {viewer.unreadReplies > 0 && <em>{viewer.unreadReplies > 99 ? "99+" : viewer.unreadReplies}</em>}
            </button>
          </div>
          <div className="account-tab-panel">
            {tab === "profile" ? (
              <form className="community-form account-profile-form" onSubmit={saveProfile}>
                <label>
                  <span>公开昵称</span>
                  <span className="community-input">
                    <UserCircle size={18} />
                    <input
                      value={nickname}
                      onChange={(event) => setNickname(event.target.value)}
                      minLength={1}
                      maxLength={10}
                      required
                    />
                  </span>
                </label>
                <label>
                  <span>登录账户</span>
                  <span className="community-input is-readonly">
                    <At size={18} />
                    <input value={viewer.username} readOnly />
                  </span>
                </label>
                {message && (
                  <p className="community-form-message" role="status">
                    {message}
                  </p>
                )}
                <button
                  className="account-nickname-save"
                  type="submit"
                  disabled={busy || nickname.trim() === viewer.nickname}
                >
                  保存昵称
                </button>
              </form>
            ) : titleIndex.loading || (!titleIndex.items && !titleIndex.error) ? (
              <div className="community-skeleton" role="status" aria-label="正在加载内容标题">
                <i />
                <i />
                <i />
              </div>
            ) : titleIndex.error ? (
              <p className="community-inline-error" role="alert">
                内容标题暂时无法加载。
                <button type="button" onClick={() => {
                  clearFailedContentRequests();
                  setTitleIndexAttempt((attempt) => attempt + 1);
                }}>
                  重试
                </button>
              </p>
            ) : tab === "comments" ? (
              <MyMessages contentLookup={contentLookup} onClose={onClose} />
            ) : tab === "received" ? (
              <ReceivedComments contentLookup={contentLookup} onClose={onClose} />
            ) : (
              <MyReplies contentLookup={contentLookup} onClose={onClose} />
            )}
          </div>
          <footer className="account-center-actions">
            <button type="button" onClick={signOut} disabled={busy}>
              <SignOut size={17} />
              退出登录
            </button>
          </footer>
        </>
      )}
    </>
  );
  return (
    <div className={`account-center${crop ? " is-cropping" : ""}`}>
      <header className="account-profile-header">
        <div className="account-avatar-control">
          <Avatar user={viewer} size="large" />
          <button type="button" onClick={() => uploadRef.current?.click()} aria-label="更换头像" disabled={busy}>
            <Camera size={17} />
          </button>
          <input ref={uploadRef} type="file" accept="image/jpeg,image/png,image/webp" onChange={chooseAvatar} hidden />
        </div>
        <div>
          <small>{viewer.role === "admin" ? "FONSCAPE ADMIN" : "FONSCAPE MEMBER"}</small>
          <h2>{viewer.nickname}</h2>
          <p>@{viewer.username}</p>
        </div>
      </header>
      {crop ? <div className="account-crop-scroll">{centerBody}</div> : centerBody}
    </div>
  );
}
