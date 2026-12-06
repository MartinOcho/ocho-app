"use client"

import { useSession } from "@/app/(main)/SessionProvider";
import { createContext, useContext, useEffect, useState } from "react";

interface ChatContextType {
  activeRoomId: string | null;
  setActiveRoomId: (id: string | null) => void;
  isMediaFullscreen: boolean;
  setIsMediaFullscreen: (fullscreen: boolean) => void;
}

const ChatContext = createContext<ChatContextType | undefined>(
  undefined,
);

let hasWarnedAboutUnavailableSessionStorage = false;

const isSessionStorageSecurityError = (error: unknown) =>
  error instanceof DOMException && error.name === "SecurityError";

const warnAboutUnavailableSessionStorage = (error: unknown) => {
  if (!hasWarnedAboutUnavailableSessionStorage) {
    console.warn(
      "Session storage is unavailable in this embedded context; the active chat selection will not persist.",
      error,
    );
    hasWarnedAboutUnavailableSessionStorage = true;
  }
};

export const useActiveRoom = () => {
  const context = useContext(ChatContext);
  if (!context) {
    throw new Error(
      "useActiveRoom must be used within an ChatProvider",
    );
  }
  return context;
};

export const ChatProvider = ({
  children,
}: {
  children: React.ReactNode;
}) => {
  const {user} = useSession();
  const userId = user.id
  const [activeRoomId, setActiveRoomId] = useState<string | null>(() => {
    if (typeof window !== "undefined") {
      try {
        return window.sessionStorage.getItem(userId) || null;
      } catch (error) {
        if (isSessionStorageSecurityError(error)) {
          warnAboutUnavailableSessionStorage(error);
          return null;
        }
        throw error;
      }
    }
    return null;
  });
  const [isMediaFullscreen, setIsMediaFullscreen] = useState(false);

  useEffect(() => {
    // Mettre à jour sessionStorage lorsque activeRoomId change
    try {
      activeRoomId
        ? window.sessionStorage.setItem(userId, activeRoomId)
        : window.sessionStorage.removeItem(userId);
    } catch (error) {
      if (isSessionStorageSecurityError(error)) {
        warnAboutUnavailableSessionStorage(error);
        return;
      }
      throw error;
    }
  }, [activeRoomId, userId]);

  return (
    <ChatContext.Provider value={{ activeRoomId, setActiveRoomId, isMediaFullscreen, setIsMediaFullscreen }}>
      {children}
    </ChatContext.Provider>
  );
};
