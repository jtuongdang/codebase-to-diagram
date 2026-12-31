public static class OrderRoutes
{
    public static void Map(RouteGroupBuilder shop)
    {
        var orders = shop.MapGroup("/orders");
        orders.MapGet("/", (Guid shop, Db db) => db.Rows($"""
            select o.id, o.total, o.status, c.name customer
            from orders o join customers c on c.id = o.customer_id
            where o.shop_id = {shop} order by o.placed_at desc
            """));
        orders.MapPost("/{id:guid}/cancel", Cancel);
    }

    static async Task<IResult> Cancel(Guid shop, Guid id, Db db)
    {
        await db.Exec($"update orders set state = 'CANCELLED' where shop_id = {shop} and id = {id}");
        return Results.NoContent();
    }
}
