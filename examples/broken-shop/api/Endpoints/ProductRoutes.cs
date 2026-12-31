public static class ProductRoutes
{
    public static void Map(RouteGroupBuilder shop) =>
        shop.MapGet("/products", (Guid shop, Db db) =>
            db.Rows($"select sku, name, price from products where shop_id = {shop}"));
}
