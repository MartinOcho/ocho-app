import prisma from "@/lib/prisma";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ postId: string }> },
) {
  try {
    const { postId } = await params;
    const post = await prisma.post.findFirst({
      where: { id: postId, visibility: "PUBLIC" },
      select: { _count: { select: { shares: true } } },
    });

    if (!post) {
      return Response.json({ error: "Post non trouvé" }, { status: 404 });
    }

    return Response.json({ shares: post._count.shares });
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
    const post = await prisma.post.findFirst({
      where: { id: postId, visibility: "PUBLIC" },
      select: { id: true },
    });

    if (!post) {
      return Response.json({ error: "Post non trouvé" }, { status: 404 });
    }

    const share = await prisma.share.create({
      data: { contentType: "POST", postId: post.id },
      select: { id: true },
    });

    return Response.json({ shareId: share.id });
  } catch (error) {
    console.error(error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}
