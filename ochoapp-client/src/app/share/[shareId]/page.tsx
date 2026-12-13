import prisma from "@/lib/prisma";
import { notFound, redirect } from "next/navigation";

interface SharePageProps {
  params: Promise<{ shareId: string }>;
}

export default async function SharePage({ params }: SharePageProps) {
  const { shareId } = await params;
  const share = await prisma.share.findUnique({
    where: { id: shareId },
    select: {
      contentType: true,
      postId: true,
      profileId: true,
    },
  });

  if (!share) notFound();

  if (share.contentType === "POST" && share.postId) {
    const post = await prisma.post.findFirst({
      where: { id: share.postId, visibility: "PUBLIC" },
      select: { id: true },
    });

    if (!post) notFound();
    redirect(`/posts/${encodeURIComponent(post.id)}?si=${encodeURIComponent(shareId)}`);
  }

  if (share.contentType === "PROFILE" && share.profileId) {
    const user = await prisma.user.findFirst({
      where: {
        id: share.profileId,
        profileVisibility: "PUBLIC",
      },
      select: { username: true },
    });

    if (!user) notFound();
    redirect(`/users/${encodeURIComponent(user.username)}?si=${encodeURIComponent(shareId)}`);
  }

  notFound();
}
