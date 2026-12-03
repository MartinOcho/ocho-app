"use client";

import { Button } from "@/components/ui/button";
import { Share2 } from "lucide-react";
import { useTranslation } from "@/context/LanguageContext";
import { toast } from "@/components/ui/use-toast";
import kyInstance from "@/lib/ky";
import { useSession } from "@/app/(main)/SessionProvider";

interface ShareProfileButtonProps {
  username: string;
  displayName: string;
}

export default function ShareProfileButton({
  username,
  displayName,
}: ShareProfileButtonProps) {
  const { t } = useTranslation();
  const { user } = useSession();

  const handleShare = async () => {
    try {
      let shareUrl = `${window.location.origin}/users/${encodeURIComponent(username)}`;

      if (user.id) {
        const { shareId } = await kyInstance
          .post(`/api/users/username/${encodeURIComponent(username)}/shares`)
          .json<{ shareId: string }>();
        shareUrl = `${window.location.origin}/share/${encodeURIComponent(shareId)}`;
      }

      if (navigator.share) {
        await navigator.share({
          title: `OchoApp - ${displayName}`,
          text: `Découvrez le profil de ${displayName} (@${username}) sur OchoApp`,
          url: shareUrl,
        });
      } else {
        await navigator.clipboard.writeText(shareUrl);
        toast({
          description: t().linkCopied,
        });
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") return;
      console.error(error);
      toast({
        variant: "destructive",
        description: t().somethingWentWrong,
      });
    }
  };

  return (
    <Button
      variant="outline"
      size="icon"
      onClick={handleShare}
      title="Partager le profil"
    >
      <Share2 className="size-5" />
    </Button>
  );
}
