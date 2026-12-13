import { Request, Response } from "express";
import type { Prisma } from "@prisma/client";
import prisma from "./prisma";
import {
  getPostDataIncludes,
  getShareDataInclude,
  getUserDataSelect,
  PostData,
  User,
  UserData,
  VerifiedUser,
} from "./types";
import { checkVerification, getCurrentUser } from "./auth";

export function calculateRelevanceScore(
  post: PostData,
  user: UserData | null,
  latestPostId?: string,
): number {
  const userId = user?.id;
  const comments = post._count.comments;
  const likes = post._count.likes;
  const bookmarks = post.bookmarks.length;

  const now = new Date();
  const postAgeHours =
    (now.getTime() - post.createdAt.getTime()) / (1000 * 60 * 60);

  // Calcul de l'engagement
  const engagementScore = likes * 2 + comments * 3 + bookmarks * 1.5;

  // Définir les fourchettes pour le facteur temporel
  let timeFactor = 1; // Par défaut pour les posts récents
  if (postAgeHours > 24 && postAgeHours <= 72) {
    timeFactor = 0.95; // Post récent (1 à 3 jours)
  } else if (postAgeHours > 72 && postAgeHours <= 168) {
    timeFactor = engagementScore > 0 ? 0.9 : 0.8; // Post modérément ancien (3 à 7 jours)
  } else if (postAgeHours > 168) {
    timeFactor = engagementScore > 0 ? 0.85 : 0.6; // Post ancien (> 7 jours)
  }
  // Bonus pour le dernier post
  const latestPostBonus = latestPostId && post.id === latestPostId ? 50 : 0;

  // Calcul du score de proximité
  const proximityScore = userId && post.user.followers.some(
    (follower) => follower.followerId === userId,
  )
    ? latestPostBonus > 0
      ? 1000
      : 100
    : 0;

  // Bonus pour les types de contenu
  const typeFactor =
    post.attachments.length > 0 ? (post.content.length ? 1.5 : 1.25) : 1;

  // Bonus pour les gradients
  const gradientFactor =
    !post.attachments.length && post.content.length < 100 && post.gradient
      ? 1.5
      : 1;

  // Calcul final
  return (
    engagementScore * timeFactor +
    proximityScore +
    typeFactor +
    gradientFactor +
    latestPostBonus
  );
}

export async function getPost(req: Request, res: Response) {
  const { postId } = <{ postId: string }>req.params;
  try {
    const { user: currentUser } = await getCurrentUser(req.headers);

    const userId = currentUser?.id;

    const user = userId ? await prisma.user.findUnique({
      where: { id: userId },
      select: getUserDataSelect(userId),
    }) : null;

    const post = await prisma.post.findUnique({
      where: {
        id: postId,
      },
      include: getPostDataIncludes(userId || ""),
    });

    if (!post) {
      return res.json({
        success: false,
        message: "Post not found",
        name: "not_found",
      });
    }

    // Check visibility
    if (post.visibility === "PRIVATE" && post.userId !== userId) {
      return res.json({
        success: false,
        message: "This post is private",
        name: "unauthorized",
      });
    }

    if (post.visibility === "FOLLOWERS" && post.userId !== userId) {
      const isFollowing = userId ? await prisma.follow.findFirst({
        where: {
          followerId: userId,
          followingId: post.userId
        }
      }) : null;

      if (!isFollowing) {
        return res.json({
          success: false,
          message: "This post is only visible to followers",
          name: "unauthorized",
        });
      }
    }

    if (user) {
        const [allScores] = await prisma.$transaction([
          prisma.postUserScore.findMany({
            where: {
              postId,
            },
            select: {
              userId: true,
              relevanceScore: true,
            },
          }),
        ]);

        const newUserScore = calculateRelevanceScore(post, user as UserData);

        const postScore =
          newUserScore +
          allScores
            .filter((score) => score.userId !== user.id)
            .reduce((acc: number, score) => acc + (score?.relevanceScore || 0), 0);

        await prisma.$transaction([
          prisma.post.update({
            where: {
              id: postId,
            },
            data: {
              relevanceScore: postScore,
            },
          }),
          prisma.postUserScore.upsert({
            where: {
              postId_userId: {
                postId,
                userId: user.id,
              },
            },
            update: {
              relevanceScore: newUserScore,
            },
            create: {
              postId,
              userId: user.id,
              relevanceScore: newUserScore,
            },
          }),
        ]);
    }

    const userVerifiedData = post.user.verified?.[0];
    const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
    const canExpire = !!(expiresAt || null);

    const expired =
      canExpire && expiresAt ? new Date().getTime() > expiresAt : false;

    const isVerified = !!userVerifiedData && !expired;

    const verified: VerifiedUser = {
      verified: isVerified,
      type: userVerifiedData?.type || null,
      expiresAt,
    };

    const author: User = {
      id: post.userId,
      username: post.user.username,
      displayName: post.user.displayName,
      avatarUrl: post.user.avatarUrl || undefined,
      bio: post.user.bio || undefined,
      verified,
      createdAt: post.user.createdAt.getTime(),
      lastSeen: post.user.lastSeen.getTime(),
    };

    const createdAt: number = post.createdAt.getTime();
    const content: string = post.content;
    const gradient: number | undefined = post.gradient || undefined;
    const id: string = post.id;
    const likes = post._count.likes;
    const comments = post._count.comments;
    const shares = post._count.shares;
    const isLiked = userId ? post.likes.length > 0 : false;
    const isBookmarked = userId ? post.bookmarks.length > 0 : false;

    const finalPost = {
      id,
      author,
      content,
      createdAt,
      attachments: post.attachments,
      gradient,
      likes,
      comments,
      shares,
      isLiked,
      isBookmarked,
    };

    return res.json({
      success: true,
      data: finalPost,
    });
  } catch (error) {
    console.error("Error getting post:", error);
    return res.json({
      success: false,
      message: "Erreur lors de la récupération du post",
    });
  }
}

export async function createPostShare(req: Request, res: Response) {
  const { postId } = <{ postId: string }>req.params;
  try {
    const { user } = await getCurrentUser(req.headers);
    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const post = await prisma.post.findFirst({
      where: { id: postId, visibility: "PUBLIC" },
      select: { id: true },
    });

    if (!post) {
      return res.status(404).json({
        success: false,
        message: "Post not found",
        name: "not_found",
      });
    }

    const share = await prisma.share.upsert({
      where: {
        userId_postId: { userId: user.id, postId: post.id },
      },
      create: {
        contentType: "POST",
        userId: user.id,
        postId: post.id,
      },
      update: {},
      select: { id: true },
    });

    return res.json({
      success: true,
      data: { shareId: share.id },
    });
  } catch (error) {
    console.error("Error creating post share:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to create share",
    });
  }
}

export async function deletePost(req: Request, res: Response) {
  const { postId } = <{ postId: string }>req.params;
  try {
    const { user, message } = await getCurrentUser(req.headers);
    if (!user) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    if (!postId) {
      return res.json({ success: false, message: "ID de post manquant" });
    }

    const postToDelete = await prisma.post.findUnique({
      where: {
        id: postId,
      },
    });

    if (!postToDelete) {
      return res.json({ success: false, message: "Post non trouvé" });
    }

    if (postToDelete.userId !== user.id) {
      return res.json({
        success: false,
        message: "Vous n'avez pas la permission de supprimer ce post",
      });
    }

    await prisma.post.delete({
      where: {
        id: postId,
      },
    });

    return res.json({
      success: true,
      message: "Post supprimé avec succès",
    });
  } catch (error) {
    console.error("Error deleting post:", error);
    return res.json({
      success: false,
      message: "Erreur lors de la suppression du post",
    });
  }
}

export async function toggleLike(req: Request, res: Response) {
  const { postId } = <{ postId: string }>req.params;
  try {
    const { user, message } = await getCurrentUser(req.headers);
    if (!user) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const userId = user.id;
    let isLiked = false;

    await prisma.$transaction(async (prisma) => {
      const existingLike = await prisma.like.findFirst({
        where: { postId, userId: userId },
      });

      if (existingLike) {
        await prisma.like.delete({
          where: {
            userId_postId: { userId, postId },
          },
        });
        isLiked = false;
      } else {
        await prisma.like.create({
          data: {
            postId,
            userId,
          },
        });
        isLiked = true;
      }
    });

    const likesCount = await prisma.like.count({
      where: { postId: postId },
    });

    return res.json({
      success: true,
      message: "Like action successful.",
      data: { isLiked, likes: likesCount },
    });
  } catch (error) {
    console.error("Error in like endpoint:", error);
    return res.json({
      success: false,
      message: "Something went wrong. Please try again.",
    });
  }
}

export async function toggleBookmark(req: Request, res: Response) {
  const { postId } = <{ postId: string }>req.params;
  try {
    const { user, message } = await getCurrentUser(req.headers);
    if (!user) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const userId = user.id;
    let isBookmarked = false;

    await prisma.$transaction(async (prisma) => {
      const existingBookmark = await prisma.bookmark.findUnique({
        where: {
          userId_postId: {
            userId,
            postId,
          },
        },
      });

      if (existingBookmark) {
        await prisma.bookmark.delete({
          where: {
            userId_postId: { userId, postId },
          },
        });
        isBookmarked = false;
      } else {
        await prisma.bookmark.create({
          data: {
            postId,
            userId,
          },
        });

        isBookmarked = true;
      }
    });

    return res.json({
      success: true,
      message: "Post bookmarked successfully.",
      data: { isBookmarked },
    });
  } catch (error) {
    console.error("Error in bookmark endpoint:", error);
    return res.json({
      success: false,
      message: "Something went wrong. Please try again.",
    });
  }
}

export async function getPostsForYou(req: Request, res: Response) {
  try {
    const { user: currentUser } = await getCurrentUser(req.headers);

    const userId = currentUser?.id;
    const user = userId ? await prisma.user.findUnique({
      where: { id: userId },
      select: getUserDataSelect(userId),
    }) : null;

    const cursor = req.query.cursor as string | undefined;
    const pageSize = 5;
    const visibilityConditions: Prisma.PostWhereInput[] = userId
      ? [
          { userId },
          {
            visibility: "FOLLOWERS" as const,
            user: {
              followers: {
                some: {
                  followerId: userId,
                },
              },
            },
          },
          { visibility: "PUBLIC" as const },
        ]
      : [{ visibility: "PUBLIC" as const }];

    // Récupérer les trois derniers posts triés par date
    const latestPosts = await prisma.post.findMany({
      include: getPostDataIncludes(userId || ""),
      where: {
        OR: visibilityConditions,
      },
      orderBy: { createdAt: "desc" },
      take: !cursor ? 3 : 0,
    });

    // Récupérer les posts suivants triés par pertinence
    const relevantPosts = await prisma.post.findMany({
      include: getPostDataIncludes(userId || ""),
      orderBy: [{ relevanceScore: "desc" }, { createdAt: "desc" }],
      take: pageSize + 1,
      cursor: cursor ? { id: cursor } : undefined,
      where: {
        id: {
          notIn: latestPosts.map((post) => post.id), // Exclure les posts déjà récupérés
        },
        OR: visibilityConditions,
      },
    });

    const allPosts = [...latestPosts, ...relevantPosts];

    const sortedPosts = allPosts
      .slice(0, pageSize)
      .map((post) => {
        const relevance = calculateRelevanceScore(post, user as UserData | null, allPosts[0]?.id);

        const userVerifiedData = post.user.verified?.[0];
        const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
        const canExpire = !!(expiresAt || null);
        const expired =
          canExpire && expiresAt ? new Date().getTime() < expiresAt : false;
        const isVerified = !!userVerifiedData && !expired;

        const verified: VerifiedUser = {
          verified: isVerified,
          type: userVerifiedData?.type || null,
          expiresAt,
        };

        const author: User = {
          id: post.userId,
          username: post.user.username,
          displayName: post.user.displayName,
          avatarUrl: post.user.avatarUrl || undefined,
          bio: post.user.bio || undefined,
          verified,
          createdAt: post.user.createdAt.getTime(),
          lastSeen: post.user.lastSeen.getTime(),
        };

        return {
          relevance,
          post: {
            id: post.id,
            author,
            content: post.content,
            createdAt: post.createdAt.getTime(),
            attachments: post.attachments,
            gradient: post.gradient || undefined,
            likes: post._count.likes,
            comments: post._count.comments,
            shares: post._count.shares,
            isLiked: userId ? post.likes.length > 0 : false,
            isBookmarked: userId ? post.bookmarks.some((b) => b.userId === userId) : false,
          },
        };
      })
      .sort((a, b) => b.relevance - a.relevance)
      .map((item) => item.post);

    const nextCursor =
      allPosts.length > pageSize + latestPosts.length
        ? allPosts[pageSize + latestPosts.length].id
        : null;

    return res.json({
      success: true,
      message: "Posts retrieved successfully",
      data: {
        posts: sortedPosts.sort(() => Math.random() - 0.5),
        nextCursor,
      },
    });
  } catch (error) {
    console.error(error);
    return res.json({
      success: false,
      message: "Internal server error",
      name: "server-error",
    });
  }
}

export async function getFollowingPosts(req: Request, res: Response) {
  try {
    const { user, message } = await getCurrentUser(req.headers);
    if (!user) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const cursor = req.query.cursor as string | undefined;
    const pageSize = 5;

    const posts = await prisma.post.findMany({
      where: {
        visibility: {
          not: "PRIVATE",
        },
        user: {
          followers: {
            some: {
              followerId: user.id,
            },
          },
        },
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            displayName: true,
            avatarUrl: true,
            bio: true,
            createdAt: true,
            lastSeen: true,
            verified: {
              select: { type: true, expiresAt: true },
            },
            followers: {
              where: { followerId: user.id },
              select: { followerId: true },
            },
          },
        },
        attachments: true,
        likes: {
          where: { userId: user.id },
          select: { userId: true },
        },
        bookmarks: {
          select: { userId: true },
        },
        _count: {
          select: {
            likes: true,
            comments: true,
            shares: { where: { userId: { not: null } } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: pageSize + 1,
      cursor: cursor ? { id: cursor } : undefined,
    });

    const sortedPosts = posts.slice(0, pageSize).map((post) => {
      const userVerifiedData = post.user.verified?.[0];
      const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
      const canExpire = !!(expiresAt || null);
      const expired =
        canExpire && expiresAt ? new Date().getTime() < expiresAt : false;
      const isVerified = !!userVerifiedData && !expired;

      const verified: VerifiedUser = {
        verified: isVerified,
        type: userVerifiedData?.type,
        expiresAt,
      };

      const author: User = {
        id: post.userId,
        username: post.user.username,
        displayName: post.user.displayName,
        avatarUrl: post.user.avatarUrl || undefined,
        bio: post.user.bio || undefined,
        verified,
        createdAt: post.user.createdAt.getTime(),
        lastSeen: post.user.lastSeen.getTime(),
      };

      return {
        id: post.id,
        author,
        content: post.content,
        createdAt: post.createdAt.getTime(),
        attachments: post.attachments,
        gradient: post.gradient || undefined,
        likes: post._count.likes,
        comments: post._count.comments,
        shares: post._count.shares,
        isLiked: post.likes.length > 0,
        isBookmarked: post.bookmarks.some((b) => b.userId === user.id),
      };
    });

    const nextCursor = posts.length > pageSize ? posts[pageSize].id : null;

    return res.json({
      success: true,
      message: "Posts retrieved successfully",
      data: {
        posts: sortedPosts,
        nextCursor,
      },
    });
  } catch (error) {
    console.error(error);
    return res.json({
      success: false,
      message: "Internal server error",
      name: "server-error",
    });
  }
}

export async function getBookmarkedPosts(req: Request, res: Response) {
  try {
    const { user, message } = await getCurrentUser(req.headers);
    if (!user) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const cursor = req.query.cursor as string | undefined;
    const pageSize = 5;

    const bookmarks = await prisma.bookmark.findMany({
      where: { userId: user.id },
      include: {
        post: {
          include: {
            user: {
              select: {
                id: true,
                username: true,
                displayName: true,
                avatarUrl: true,
                bio: true,
                createdAt: true,
                lastSeen: true,
                verified: {
                  select: { type: true, expiresAt: true },
                },
              },
            },
            attachments: true,
            likes: {
              where: { userId: user.id },
              select: { userId: true },
            },
            bookmarks: {
              select: { userId: true },
            },
            _count: {
              select: {
                likes: true,
                comments: true,
                shares: { where: { userId: { not: null } } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: pageSize + 1,
      cursor: cursor ? { id: cursor } : undefined,
    });

    const posts = bookmarks.map((b) => b.post);

    const finalPosts = posts.slice(0, pageSize).map((post) => {
      const userVerifiedData = post.user.verified?.[0];
      const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
      const canExpire = !!(expiresAt || null);
      const expired =
        canExpire && expiresAt ? new Date().getTime() < expiresAt : false;
      const isVerified = !!userVerifiedData && !expired;

      const verified: VerifiedUser = {
        verified: isVerified,
        type: userVerifiedData?.type,
        expiresAt,
      };

      const author: User = {
        id: post.userId,
        username: post.user.username,
        displayName: post.user.displayName,
        avatarUrl: post.user.avatarUrl || undefined,
        bio: post.user.bio || undefined,
        verified,
        createdAt: post.user.createdAt.getTime(),
        lastSeen: post.user.lastSeen.getTime(),
      };

      return {
        id: post.id,
        author,
        content: post.content,
        createdAt: post.createdAt.getTime(),
        attachments: post.attachments,
        gradient: post.gradient || undefined,
        likes: post._count.likes,
        comments: post._count.comments,
        shares: post._count.shares,
        isLiked: post.likes.length > 0,
        isBookmarked: true,
      };
    });

    const nextCursor =
      bookmarks.length > pageSize ? bookmarks[pageSize].id : null;

    return res.json({
      success: true,
      message: "Posts retrieved successfully",
      data: {
        posts: finalPosts,
        nextCursor,
      },
    });
  } catch (error) {
    console.error(error);
    return res.json({
      success: false,
      message: "Internal server error",
      name: "server-error",
    });
  }
}

export async function createPost(req: Request, res: Response) {
  try {
    const { user, message } = await getCurrentUser(req.headers);
    if (!user) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const rawContent = typeof req.body?.content === "string" ? req.body.content : "";
    const content = rawContent.trim();
    const mediaIdsInput: unknown[] = Array.isArray(req.body?.mediaIds) ? req.body.mediaIds : [];
    const normalizedMediaIds = mediaIdsInput
      .filter((id: unknown): id is string => typeof id === "string")
      .map((id: string) => id.trim())
      .filter((id: string) => id.length > 0);

    if (normalizedMediaIds.length > 10) {
      return res.json({
        success: false,
        message: "Vous pouvez ajouter jusqu'à 10 médias maximum.",
        name: "invalid_media",
      });
    }

    if (normalizedMediaIds.length === 0 && content.length === 0) {
      return res.json({
        success: false,
        message: "Le contenu du post ne peut pas être vide sans média.",
        name: "invalid_content",
      });
    }

    const validVisibility = ["PUBLIC", "FOLLOWERS", "PRIVATE"] as const;
    const visibilityValue = typeof req.body?.visibility === "string"
      ? req.body.visibility.toUpperCase()
      : "PUBLIC";

    if (!validVisibility.includes(visibilityValue as (typeof validVisibility)[number])) {
      return res.json({
        success: false,
        message: "La visibilité du post est invalide.",
        name: "invalid_visibility",
      });
    }

    if (normalizedMediaIds.length > 0) {
      const existingMedia = await prisma.media.findMany({
        where: {
          id: {
            in: normalizedMediaIds,
          },
        },
        select: {
          id: true,
          url: true,
        },
      });

      const foundMediaIds = new Set(existingMedia.map((media) => media.id));
      const missingMediaIds = normalizedMediaIds.filter((id) => !foundMediaIds.has(id));

      if (missingMediaIds.length > 0) {
        return res.json({
          success: false,
          message: "Un ou plusieurs médias sont invalides ou introuvables.",
          name: "invalid_media",
        });
      }

      const brokenMedia = existingMedia.filter((media) => {
        if (!media.url || !media.url.trim()) {
          return true;
        }

        try {
          const parsed = new URL(media.url);
          return !(parsed.protocol === "http:" || parsed.protocol === "https:");
        } catch {
          return true;
        }
      });

      if (brokenMedia.length > 0) {
        return res.json({
          success: false,
          message: "Un ou plusieurs médias sont corrompus ou inaccessibles.",
          name: "invalid_media",
        });
      }
    }

    const gradientValue = typeof req.body?.gradient === "number" && Number.isInteger(req.body.gradient)
      ? req.body.gradient
      : null;

    const post = await prisma.post.create({
      data: {
        content,
        userId: user.id,
        gradient: gradientValue,
        visibility: visibilityValue as (typeof validVisibility)[number],
        attachments: {
          connect: normalizedMediaIds.map((id) => ({ id })),
        },
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            displayName: true,
            avatarUrl: true,
            bio: true,
            createdAt: true,
            lastSeen: true,
            verified: {
              select: { type: true, expiresAt: true },
            },
          },
        },
        attachments: true,
        likes: {
          where: { userId: user.id },
          select: { userId: true },
        },
        bookmarks: {
          where: { userId: user.id },
          select: { userId: true },
        },
        _count: {
          select: {
            likes: true,
            comments: true,
            shares: { where: { userId: { not: null } } },
          },
        },
      },
    });

    const userVerifiedData = post.user.verified?.[0];
    const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
    const canExpire = !!(expiresAt || null);
    const expired =
      canExpire && expiresAt ? new Date().getTime() < expiresAt : false;
    const isVerified = !!userVerifiedData && !expired;

    const verified: VerifiedUser = {
      verified: isVerified,
      type: userVerifiedData?.type,
      expiresAt,
    };

    const author: User = {
      id: post.userId,
      username: post.user.username,
      displayName: post.user.displayName,
      avatarUrl: post.user.avatarUrl || undefined,
      bio: post.user.bio || undefined,
      verified,
      createdAt: post.user.createdAt.getTime(),
      lastSeen: post.user.lastSeen.getTime(),
    };

    const newPost = {
      id: post.id,
      author,
      content: post.content,
      createdAt: post.createdAt.getTime(),
      attachments: post.attachments,
      gradient: post.gradient || undefined,
      likes: post._count.likes,
      comments: post._count.comments,
      shares: post._count.shares,
      isLiked: post.likes.length > 0,
      isBookmarked: post.bookmarks.length > 0,
    };

    return res.json({
      success: true,
      message: "Post publié avec succès.",
      data: newPost,
    });
  } catch (error) {
    console.error(error);
    return res.json({
      success: false,
      message: "Quelque chose s'est mal passé. Veuillez réessayer.",
    });
  }
}

export async function getUserPosts(req: Request, res: Response) {
  const { userId: targetUserId } = <{ userId: string }>req.params;
  try {
    const { user: currentUser } = await getCurrentUser(req.headers);
    const userId = currentUser?.id;

    if (!targetUserId) {
      return res.json({
        success: false,
        message: "User ID is required",
      });
    }

    const targetUser = (await prisma.user.findFirst({
      where: {
        OR: [{ id: targetUserId }, { username: targetUserId }],
      },
      select: getUserDataSelect(userId || ""),
    })) as UserData | undefined;

    if (!targetUser) {
      return res.json({
        success: false,
        message: "User not found",
      });
    }

    // Check profile visibility
    if (targetUser.id !== userId) {
      if (targetUser.profileVisibility === "PRIVATE") {
        return res.json({
          success: false,
          message: "This profile is private",
          name: "private_profile",
        });
      }
      if (targetUser.profileVisibility === "FOLLOWERS") {
        const isFollowingCheck = userId
          ? await prisma.follow.findFirst({
              where: {
                followerId: userId,
                followingId: targetUser.id,
              },
            })
          : null;

        if (!isFollowingCheck) {
          return res.json({
            success: false,
            message: "This profile is only visible to followers",
            name: "followers_only",
          });
        }
      }
    }

    const cursor = req.query.cursor as string | undefined;
    const pageSize = 5;

    const visibilityConditions: Prisma.PostWhereInput[] = userId
      ? [
          { userId },
          {
            visibility: "FOLLOWERS" as const,
            user: {
              followers: {
                some: {
                  followerId: userId,
                },
              },
            },
          },
          { visibility: "PUBLIC" as const },
        ]
      : [{ visibility: "PUBLIC" as const }];

    const posts = await prisma.post.findMany({
      where: {
        AND: [
          { userId: targetUser.id },
          {
            OR: visibilityConditions,
          },
        ],
      },
      include: {
        user: {
          select: getUserDataSelect(userId || ""),
        },
        attachments: true,
        likes: userId
          ? {
              where: { userId: userId },
              select: { userId: true },
            }
          : undefined,
        bookmarks: userId
          ? {
              where: { userId: userId },
              select: { userId: true },
            }
          : undefined,
        _count: {
          select: {
            likes: true,
            comments: true,
            shares: { where: { userId: { not: null } } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: pageSize + 1,
      cursor: cursor ? { id: cursor } : undefined,
    });

    const finalPosts = posts.slice(0, pageSize).map((post) => {
      const userVerifiedData = post.user.verified?.[0];
      const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
      const canExpire = !!(expiresAt || null);
      const expired =
        canExpire && expiresAt ? new Date().getTime() < expiresAt : false;
      const isVerified = !!userVerifiedData && !expired;

      const verified: VerifiedUser = {
        verified: isVerified,
        type: userVerifiedData?.type || null,
        expiresAt,
      };

      const author = {
        id: post.userId,
        username: post.user.username,
        displayName: post.user.displayName,
        avatarUrl: post.user.avatarUrl || undefined,
        bio: post.user.bio || undefined,
        verified,
        createdAt: post.user.createdAt.getTime(),
        lastSeen: post.user.lastSeen.getTime(),
      };

      const isBookmarked = userId ? (post.bookmarks?.length || 0) > 0 : false;

      return {
        id: post.id,
        author,
        content: post.content,
        createdAt: post.createdAt.getTime(),
        attachments: post.attachments,
        gradient: post.gradient || undefined,
        likes: post._count.likes,
        comments: post._count.comments,
        shares: post._count.shares,
        isLiked: userId ? (post.likes?.length || 0) > 0 : false,
        isBookmarked,
      };
    });

    const nextCursor = posts.length > pageSize ? posts[pageSize].id : null;

    return res.json({
      success: true,
      message: "Posts de l'utilisateur récupérés avec succès",
      data: {
        posts: finalPosts,
        nextCursor,
      },
    });
  } catch (error) {
    console.error(error);
    return res.json({
      success: false,
      message: "Quelque chose s'est mal passé. Veuillez réessayer.",
    });
  }
}

export async function updatePost(req: Request, res: Response) {
  try {
    const { user, message } = await getCurrentUser(req.headers);
    if (!user) {
      return res.json({
        success: false,
        message: message || "Utilisateur non authentifié.",
        name: "invalid_session",
      });
    }

    const { postId } = <{ postId: string }>req.params;
    if (!postId) {
      return res.json({
        success: false,
        message: "Identifiant du post requis.",
        name: "invalid_request",
      });
    }

    const existingPost = await prisma.post.findUnique({
      where: { id: postId },
      include: { attachments: true },
    });

    if (!existingPost) {
      return res.json({
        success: false,
        message: "Publication introuvable.",
        name: "not_found",
      });
    }

    if (existingPost.userId !== user.id) {
      return res.json({
        success: false,
        message: "Vous n'êtes pas autorisé à modifier cette publication.",
        name: "unauthorized",
      });
    }

    const rawContent = typeof req.body?.content === "string" ? req.body.content : "";
    const content = rawContent.trim();

    if (content.length === 0 && existingPost.attachments.length === 0) {
      return res.json({
        success: false,
        message: "Le contenu du post ne peut pas être vide sans média.",
        name: "invalid_content",
      });
    }

    const gradientValue = req.body?.gradient !== undefined
      ? (typeof req.body.gradient === "number" && Number.isInteger(req.body.gradient) ? req.body.gradient : null)
      : existingPost.gradient;

    const validVisibility = ["PUBLIC", "FOLLOWERS", "PRIVATE"] as const;
    const visibilityValue = typeof req.body?.visibility === "string"
      ? req.body.visibility.toUpperCase()
      : existingPost.visibility;

    if (!validVisibility.includes(visibilityValue as (typeof validVisibility)[number])) {
      return res.json({
        success: false,
        message: "La visibilité du post est invalide.",
        name: "invalid_visibility",
      });
    }

    const updatedPost = await prisma.post.update({
      where: { id: postId },
      data: {
        content,
        gradient: gradientValue,
        visibility: visibilityValue as (typeof validVisibility)[number],
        // Intégrité stricte : les médias attachés ne sont jamais touchés ni modifiés
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            displayName: true,
            avatarUrl: true,
            bio: true,
            createdAt: true,
            lastSeen: true,
            verified: {
              select: { type: true, expiresAt: true },
            },
          },
        },
        attachments: true,
        likes: {
          where: { userId: user.id },
          select: { userId: true },
        },
        bookmarks: {
          where: { userId: user.id },
          select: { userId: true },
        },
        _count: {
          select: {
            likes: true,
            comments: true,
            shares: { where: { userId: { not: null } } },
          },
        },
      },
    });

    const userVerifiedData = updatedPost.user.verified?.[0];
    const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
    const canExpire = !!(expiresAt || null);
    const expired =
      canExpire && expiresAt ? new Date().getTime() < expiresAt : false;
    const isVerified = !!userVerifiedData && !expired;

    const verified: VerifiedUser = {
      verified: isVerified,
      type: userVerifiedData?.type,
      expiresAt,
    };

    const author: User = {
      id: updatedPost.userId,
      username: updatedPost.user.username,
      displayName: updatedPost.user.displayName,
      avatarUrl: updatedPost.user.avatarUrl || undefined,
      bio: updatedPost.user.bio || undefined,
      verified,
      createdAt: updatedPost.user.createdAt.getTime(),
      lastSeen: updatedPost.user.lastSeen.getTime(),
    };

    const postResponse = {
      id: updatedPost.id,
      author,
      content: updatedPost.content,
      createdAt: updatedPost.createdAt.getTime(),
      attachments: updatedPost.attachments,
      gradient: updatedPost.gradient || undefined,
      likes: updatedPost._count.likes,
      comments: updatedPost._count.comments,
      shares: updatedPost._count.shares,
      isLiked: updatedPost.likes.length > 0,
      isBookmarked: updatedPost.bookmarks.length > 0,
    };

    return res.json({
      success: true,
      message: "Publication modifiée avec succès.",
      data: postResponse,
    });
  } catch (error) {
    console.error(error);
    return res.json({
      success: false,
      message: "Quelque chose s'est mal passé. Veuillez réessayer.",
    });
  }
}

export async function getSharePreview(req: Request, res: Response) {
  const { shareId } = <{ shareId: string }>req.params;
  try {
    const { user } = await getCurrentUser(req.headers);
    const share = await prisma.share.findUnique({
      where: { id: shareId },
      include: getShareDataInclude(user?.id || ""),
    });

    if (!share) {
      return res.status(404).json({
        success: false,
        message: "Share not found",
        name: "not_found",
      });
    }

    let formattedPost = null;
    if (share.post) {
      const userVerifiedData = share.post.user.verified?.[0];
      const expiresAt = userVerifiedData?.expiresAt?.getTime() || null;
      const canExpire = !!(expiresAt || null);
      const expired = canExpire && expiresAt ? new Date().getTime() > expiresAt : false;
      const isVerified = !!userVerifiedData && !expired;

      const verified: VerifiedUser = {
        verified: isVerified,
        type: userVerifiedData?.type || null,
        expiresAt,
      };

      const author: User = {
        id: share.post.userId,
        username: share.post.user.username,
        displayName: share.post.user.displayName,
        avatarUrl: share.post.user.avatarUrl || undefined,
        bio: share.post.user.bio || undefined,
        verified,
        createdAt: share.post.user.createdAt.getTime(),
        lastSeen: share.post.user.lastSeen.getTime(),
      };

      const userId = user?.id;
      formattedPost = {
        id: share.post.id,
        author,
        content: share.post.content,
        createdAt: share.post.createdAt.getTime(),
        attachments: share.post.attachments,
        gradient: share.post.gradient || undefined,
        likes: share.post._count.likes,
        comments: share.post._count.comments,
        shares: share.post._count.shares,
        isLiked: userId ? share.post.likes.length > 0 : false,
        isBookmarked: userId ? share.post.bookmarks.length > 0 : false,
        visibility: share.post.visibility,
      };
    }

    let formattedProfile = null;
    if (share.profile) {
      const pVerifiedData = share.profile.verified?.[0];
      const pExpiresAt = pVerifiedData?.expiresAt?.getTime() || null;
      const pCanExpire = !!(pExpiresAt || null);
      const pExpired = pCanExpire && pExpiresAt ? new Date().getTime() > pExpiresAt : false;
      const pIsVerified = !!pVerifiedData && !pExpired;

      const pVerified: VerifiedUser = {
        verified: pIsVerified,
        type: pVerifiedData?.type || null,
        expiresAt: pExpiresAt,
      };

      const isFollowing = user?.id ? share.profile.followers.some((f) => f.followerId === user.id) : false;

      formattedProfile = {
        id: share.profile.id,
        username: share.profile.username,
        displayName: share.profile.displayName,
        avatarUrl: share.profile.avatarUrl || undefined,
        bio: share.profile.bio || undefined,
        verified: pVerified,
        createdAt: share.profile.createdAt.getTime(),
        lastSeen: share.profile.lastSeen.getTime(),
        followersCount: share.profile._count.followers,
        postsCount: share.profile._count.posts,
        isFollowing,
      };
    }

    let formattedSharer = null;
    if (share.user) {
      const sVerifiedData = share.user.verified?.[0];
      const sExpiresAt = sVerifiedData?.expiresAt?.getTime() || null;
      const sCanExpire = !!(sExpiresAt || null);
      const sExpired = sCanExpire && sExpiresAt ? new Date().getTime() > sExpiresAt : false;
      const sIsVerified = !!sVerifiedData && !sExpired;

      const sVerified: VerifiedUser = {
        verified: sIsVerified,
        type: sVerifiedData?.type || null,
        expiresAt: sExpiresAt,
      };

      const isFollowing = user?.id ? share.user.followers.some((f) => f.followerId === user.id) : false;

      formattedSharer = {
        id: share.user.id,
        username: share.user.username,
        displayName: share.user.displayName,
        avatarUrl: share.user.avatarUrl || undefined,
        bio: share.user.bio || undefined,
        verified: sVerified,
        createdAt: share.user.createdAt.getTime(),
        lastSeen: share.user.lastSeen.getTime(),
        followersCount: share.user._count.followers,
        postsCount: share.user._count.posts,
        isFollowing,
      };
    }

    return res.json({
      success: true,
      data: {
        contentType: share.contentType,
        postId: share.postId || undefined,
        profileId: share.profileId || undefined,
        post: formattedPost,
        profile: formattedProfile,
        sharedBy: formattedSharer,
      },
    });
  } catch (error) {
    console.error("Error getting share preview:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
}


