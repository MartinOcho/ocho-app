import { validateRequest } from "@/auth";
import prisma from "@/lib/prisma";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ postId: string }> },
) {
  try {
    const { postId } = await params;
    const post = await prisma.post.findFirst({
      where: { id: postId, visibility: "PUBLIC" },
      select: { id: true },
    });

    if (!post) {
      return Response.json({ error: "Post non trouvé" }, { status: 404 });
    }

    const shares = await prisma.share.count({
      where: {
        contentType: "POST",
        postId: post.id,
        userId: { not: null },
      },
    });

    return Response.json({ shares });
  } catch (error) {
    console.error(error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ postId: string }> },
) {
  try {
    const { postId } = await params;
    const { user } = await validateRequest();
    if (!user) {
      return Response.json({ error: "Action non autorisée" }, { status: 401 });
    }

    const post = await prisma.post.findFirst({
      where: { id: postId, visibility: "PUBLIC" },
      select: { id: true },
    });

    if (!post) {
      return Response.json({ error: "Post non trouvé" }, { status: 404 });
    }

    const share = await prisma.share.upsert({
      where: {
        userId_postId: {
          userId: user.id,
          postId: post.id,
        },
      },
      create: {
        contentType: "POST",
        userId: user.id,
        postId: post.id,
      },
      update: {},
      select: { id: true },
    });
    const shares = await prisma.share.count({
      where: {
        contentType: "POST",
        postId: post.id,
        userId: { not: null },
      },
    });

    return Response.json({ shareId: share.id, shares });
  } catch (error) {
    console.error(error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}
