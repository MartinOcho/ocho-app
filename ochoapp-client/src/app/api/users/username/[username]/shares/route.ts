import prisma from "@/lib/prisma";
import { validateRequest } from "@/auth";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ username: string }> },
) {
  try {
    const { username } = await params;
    const { user: sharer } = await validateRequest();
    const user = await prisma.user.findFirst({
      where: {
        username: { equals: username, mode: "insensitive" },
        profileVisibility: "PUBLIC",
      },
      select: { id: true },
    });

    if (!user) {
      return Response.json({ error: "Profile not found" }, { status: 404 });
    }

    const share = sharer
      ? await prisma.share.upsert({
          where: {
            userId_profileId: {
              userId: sharer.id,
              profileId: user.id,
            },
          },
          create: {
            contentType: "PROFILE",
            userId: sharer.id,
            profileId: user.id,
          },
          update: {},
          select: { id: true },
        })
      : await prisma.share.create({
          data: { contentType: "PROFILE", profileId: user.id },
          select: { id: true },
        });

    return Response.json({ shareId: share.id });
  } catch (error) {
    console.error(error);
    return Response.json({ error: "Internal server error" }, { status: 500 });
  }
}
