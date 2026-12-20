import { NextResponse } from "next/server";
import { prisma, getEffectiveBranchId } from "@/lib/db";
import { verifyToken } from "@/lib/auth";
import { cookies } from "next/headers";

export async function GET(req: Request) {
  try {
    const cookieStore = await cookies();
    const token = cookieStore.get("restro_token")?.value;

    if (!token) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const payload = await verifyToken(token);
    if (!payload || !payload.restaurantId) {
      return NextResponse.json({ error: "Invalid token or tenant missing" }, { status: 401 });
    }

    // In a multi-branch setup, Waiters are assigned to a branchId, or Owners default to restaurant's branch
    const branchId = await getEffectiveBranchId(payload);

    if (!branchId) {
      return NextResponse.json({ error: "User is not assigned to a branch and no branch found" }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const isLite = searchParams.get("lite") === "1";

    const tablesQuery = prisma.restaurantTable.findMany({
      where: { branchId },
      orderBy: { name: "asc" }
    });

    const activeOrdersQuery = prisma.order.findMany({
      where: {
        branchId,
        status: { in: ["PENDING", "PREPARING", "READY", "SERVED"] }
      },
      include: {
        // Select only menuItem.name so Base64 item images aren't resent on every active order poll
        items: { include: { menuItem: { select: { name: true } } } },
        table: true,
        rider: true,
        user: { select: { name: true } }
      },
      orderBy: { createdAt: "desc" }
    });

    if (isLite) {
      const [tables, activeOrders] = await Promise.all([tablesQuery, activeOrdersQuery]);
      return NextResponse.json({
        success: true,
        data: { tables, activeOrders }
      });
    }

    // Execute full initial queries in parallel
    const [tables, categories, menuItems, riders, activeOrders, restaurant] = await Promise.all([
      tablesQuery,
      prisma.category.findMany({
        where: { restaurantId: payload.restaurantId },
        orderBy: { sortOrder: "asc" }
      }),
      prisma.menuItem.findMany({
        where: { restaurantId: payload.restaurantId },
        orderBy: { name: "asc" }
      }),
      prisma.user.findMany({
        where: { 
          restaurantId: payload.restaurantId,
          role: "RIDER"
        },
        select: {
          id: true,
          name: true,
          phone: true
        },
        orderBy: { name: "asc" }
      }),
      activeOrdersQuery,
      prisma.$queryRaw<Array<{ hasTax: boolean; taxRate: number }>>`
        SELECT "hasTax", "taxRate" FROM "Restaurant" WHERE id = ${payload.restaurantId} LIMIT 1
      `
    ]);

    const taxInfo = Array.isArray(restaurant) && restaurant.length > 0 ? restaurant[0] : null;

    return NextResponse.json({
      success: true,
      data: {
        tables,
        categories,
        menuItems,
        riders,
        activeOrders,
        taxConfig: {
          hasTax: Boolean(taxInfo?.hasTax),
          taxRate: Number(taxInfo?.taxRate || 0)
        }
      }
    });

  } catch (error) {
    console.error("POS Init Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
