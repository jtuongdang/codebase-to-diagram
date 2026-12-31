var builder = WebApplication.CreateBuilder(args);
var connection = Environment.GetEnvironmentVariable("SHOP_DB") ?? throw new InvalidOperationException("SHOP_DB");
builder.Services.AddSingleton(new Db(connection));
var app = builder.Build();

var shop = app.MapGroup("/v1/shops/{shop:guid}").RequireAuthorization();
OrderRoutes.Map(shop);
ProductRoutes.Map(shop);
app.Run();
