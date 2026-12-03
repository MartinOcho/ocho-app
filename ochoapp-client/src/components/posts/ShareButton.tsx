"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Send } from "lucide-react";
import { useState } from "react";
import kyInstance from "@/lib/ky";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/context/LanguageContext";
import { useToast } from "../ui/use-toast";

interface ShareInfo {
  shares: number;
}

interface ShareResponse {
  shareId: string;
}

interface ShareButtonProps {
  postId: string;
  initialCount: number;
  content: string;
  authorDisplayName: string;
  className?: string;
}

export default function ShareButton({
  postId,
  initialCount,
  content,
  authorDisplayName,
}: ShareButtonProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [isSharing, setIsSharing] = useState(false);
  const queryKey = ["share-info", postId];

  const { data } = useQuery({
    queryKey,
    queryFn: () =>
      kyInstance.get(`/api/posts/${postId}/shares`).json<ShareInfo>(),
    initialData: { shares: initialCount },
    staleTime: Infinity,
  });

  const { mutateAsync, isPending } = useMutation({
    mutationFn: () =>
      kyInstance.post(`/api/posts/${postId}/shares`).json<ShareResponse>(),
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey });
      const previousState = queryClient.getQueryData<ShareInfo>(queryKey);

      queryClient.setQueryData<ShareInfo>(queryKey, {
        shares: (previousState?.shares ?? initialCount) + 1,
      });

      return { previousState };
    },
    onError: (error, _variables, context) => {
      if (context?.previousState) {
        queryClient.setQueryData(queryKey, context.previousState);
      }
    },
  });

  const handleShare = async () => {
    setIsSharing(true);
    try {
      const { shareId } = await mutateAsync();
      const shareUrl = `${window.location.origin}/share/${encodeURIComponent(shareId)}`;
      if (navigator.share) {
        await navigator.share({
          title: `OchoApp - ${t("usersPost", { name: authorDisplayName })}`,
          text: content.slice(0, 100),
          url: shareUrl,
        });
      } else {
        await navigator.clipboard.writeText(shareUrl);
        toast({ description: t("linkCopied") });
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      console.error(error);
      toast({
        variant: "destructive",
        description: t("somethingWentWrong"),
      });
    } finally {
      setIsSharing(false);
    }
  };

  const { share, shares } = t();

  return (
    <button
      type="button"
      title={share}
      aria-label={`${share}${data.shares ? ` (${data.shares})` : ""}`}
      onClick={handleShare}
      disabled={isSharing || isPending}
      className={cn("hover:bg-muted flex min-h-10 items-center gap-2 rounded-full px-3 text-sm font-medium transition-colors")}
    >
      <Send className="size-5" />
      {!!data.shares && (
        <>
          <span>{data.shares}</span>
          <span className="max-sm:hidden">
            {data.shares === 1 ? share : shares}
          </span>
        </>
      )}
      {!data.shares && (
        <span className="max-sm:hidden">{share}</span>
      )}
    </button>
  );
}
