using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

// Analyze fixture syntax and symbols only. No fixture code is emitted or run.
var root = args[0];
var families = args.Skip(1).ToHashSet(StringComparer.Ordinal);
var parseOptions = new CSharpParseOptions(LanguageVersion.CSharp12);
var trees = Directory.EnumerateFiles(root, "*.cs", SearchOption.AllDirectories).Order(StringComparer.Ordinal)
    .Select(file => CSharpSyntaxTree.ParseText(File.ReadAllText(file), parseOptions,
        Path.GetRelativePath(root, file).Replace(Path.DirectorySeparatorChar, '/')))
    .ToArray();
var runtime = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
var references = Directory.EnumerateFiles(runtime, "*.dll")
    .Select(file => MetadataReference.CreateFromFile(file));
var compilation = CSharpCompilation.Create("Fixture", trees, references,
    new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
var errors = compilation.GetDiagnostics().Where(d => d.Severity == DiagnosticSeverity.Error).ToArray();
var declarations = new List<object>();
var sites = new List<object>();
var edges = new List<object>();

foreach (var tree in trees)
{
    var model = compilation.GetSemanticModel(tree);
    foreach (var method in tree.GetRoot().DescendantNodes().OfType<BaseMethodDeclarationSyntax>())
    {
        var name = method switch
        {
            MethodDeclarationSyntax m => m.Identifier.ValueText,
            ConstructorDeclarationSyntax c => c.Identifier.ValueText,
            _ => null
        };
        if (name != null && families.Contains(name))
            declarations.Add(new { name, at = Declaration(method) });
        foreach (var node in method.DescendantNodes().Where(IsCall))
            Observe(node, method, model);
    }
}

Console.WriteLine(JsonSerializer.Serialize(new {
    producer = "Roslyn", declarations, sites, edges, diagnostics = errors.Select(d => d.Id)
}));

static string Position(LinePosition point) => $"{point.Line + 1}:{point.Character}";

static string Declaration(SyntaxNode node) =>
    node.SyntaxTree.FilePath + "#" + Position(node.GetLocation().GetLineSpan().StartLinePosition);

static bool IsCall(SyntaxNode node) =>
    node is InvocationExpressionSyntax or BaseObjectCreationExpressionSyntax or ConstructorInitializerSyntax;

static string? WrittenName(SyntaxNode node) => node switch
{
    InvocationExpressionSyntax invocation => WrittenName(invocation.Expression),
    MemberAccessExpressionSyntax member => member.Name.Identifier.ValueText,
    MemberBindingExpressionSyntax conditional => conditional.Name.Identifier.ValueText,
    SimpleNameSyntax simple => simple.Identifier.ValueText,
    ObjectCreationExpressionSyntax construction => WrittenName(construction.Type),
    QualifiedNameSyntax qualified => qualified.Right.Identifier.ValueText,
    _ => null
};

void Observe(SyntaxNode node, BaseMethodDeclarationSyntax caller, SemanticModel model)
{
    var info = model.GetSymbolInfo(node);
    var method = info.Symbol as IMethodSymbol;
    var name = method?.MethodKind == MethodKind.Constructor
        ? method.ContainingType.Name
        : WrittenName(node);
    if (name == null || !families.Contains(name)) return;
    var location = node.GetLocation().GetLineSpan();
    var file = node.SyntaxTree.FilePath;
    var start = Position(location.StartLinePosition);
    var end = Position(location.EndLinePosition);
    if (method == null)
    {
        var diagnostics = errors.Where(d => d.Location.SourceTree == node.SyntaxTree &&
            node.Span.Contains(d.Location.SourceSpan)).ToArray();
        if (diagnostics.Length == 0) throw new InvalidOperationException("No symbol or diagnostic for " + node);
        var status = diagnostics.Any(d => d.Id == "CS0121") ? "ambiguous" : "rejected";
        sites.Add(new { file, start, end, status, name });
        return;
    }

    var definition = (method.ReducedFrom ?? method).OriginalDefinition;
    var target = Declaration(definition.DeclaringSyntaxReferences.Single().GetSyntax());
    sites.Add(new { file, start, end, status = "resolved", target, name });
    // A local function has its own graph node, even inside a constructor.
    SyntaxNode source = node.Ancestors().OfType<LocalFunctionStatementSyntax>().FirstOrDefault() ?? (SyntaxNode)caller;
    edges.Add(new { from = Declaration(source), to = target });
}
