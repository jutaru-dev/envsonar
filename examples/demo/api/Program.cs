var builder = WebApplication.CreateBuilder(args);

var db = builder.Configuration.GetConnectionString("Default");
var issuer = builder.Configuration["Jwt:Issuer"];
var signingKey = builder.Configuration["Jwt:Key"];
builder.Services.Configure<SmtpOptions>(builder.Configuration.GetSection("Smtp"));

var app = builder.Build();
app.Run();
