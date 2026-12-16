import java.util.IdentityHashMap
import org.jetbrains.kotlin.compiler.plugin.CompilerPluginRegistrar
import org.jetbrains.kotlin.compiler.plugin.ExperimentalCompilerApi
import org.jetbrains.kotlin.config.CompilerConfiguration
import org.jetbrains.kotlin.config.KotlinCompilerVersion
import org.jetbrains.kotlin.diagnostics.DiagnosticReporter
import org.jetbrains.kotlin.fir.FirElement
import org.jetbrains.kotlin.fir.FirSession
import org.jetbrains.kotlin.fir.analysis.checkers.MppCheckerKind
import org.jetbrains.kotlin.fir.analysis.checkers.context.CheckerContext
import org.jetbrains.kotlin.fir.analysis.checkers.declaration.DeclarationCheckers
import org.jetbrains.kotlin.fir.analysis.checkers.declaration.FirFileChecker
import org.jetbrains.kotlin.fir.analysis.extensions.FirAdditionalCheckersExtension
import org.jetbrains.kotlin.fir.declarations.FirFile
import org.jetbrains.kotlin.fir.declarations.FirSimpleFunction
import org.jetbrains.kotlin.fir.expressions.FirFunctionCall
import org.jetbrains.kotlin.fir.extensions.FirExtensionRegistrar
import org.jetbrains.kotlin.fir.extensions.FirExtensionRegistrarAdapter
import org.jetbrains.kotlin.fir.references.FirResolvedErrorReference
import org.jetbrains.kotlin.fir.references.FirResolvedNamedReference
import org.jetbrains.kotlin.fir.symbols.FirBasedSymbol
import org.jetbrains.kotlin.fir.symbols.impl.FirCallableSymbol
import org.jetbrains.kotlin.fir.unwrapSubstitutionOverrides
import org.jetbrains.kotlin.fir.visitors.FirVisitorVoid

@OptIn(ExperimentalCompilerApi::class)
class Reporter : CompilerPluginRegistrar() {
    override val supportsK2 = true

    override fun ExtensionStorage.registerExtensions(configuration: CompilerConfiguration) {
        check(KotlinCompilerVersion.VERSION == "2.2.21") { "Expected Kotlin 2.2.21" }
        FirExtensionRegistrarAdapter.registerExtension(object : FirExtensionRegistrar() {
            override fun ExtensionRegistrarContext.configurePlugin() {
                +::Checks
            }
        })
    }
}

private class Checks(session: FirSession) : FirAdditionalCheckersExtension(session) {
    override val declarationCheckers = object : DeclarationCheckers() {
        override val fileCheckers = setOf(ReportFile())
    }
}

// Assign an ID to the actual FIR symbol, including forward and cross-file references.
// Checking before lowering retains erroneous calls as well as source overloads.
private class ReportFile : FirFileChecker(MppCheckerKind.Common) {
    private val symbols = IdentityHashMap<FirBasedSymbol<*>, Int>()

    private fun id(symbol: FirBasedSymbol<*>): Int {
        // A call on a generic receiver can select a substituted symbol.
        // Link it to its source declaration while keeping real overrides distinct.
        val source = if (symbol is FirCallableSymbol<*>) symbol.unwrapSubstitutionOverrides() else symbol
        return symbols.getOrPut(source) { symbols.size }
    }

    context(context: CheckerContext, reporter: DiagnosticReporter)
    override fun check(declaration: FirFile) {
        val file = requireNotNull(declaration.sourceFile?.path)
        val lines = requireNotNull(declaration.sourceFileLinesMapping)
        fun position(offset: Int): String {
            // Native reports use one-based lines and zero-based UTF-16 columns.
            val (line, column) = lines.getLineAndColumnByOffset(offset)
            return "${line + 1}:$column"
        }

        declaration.accept(object : FirVisitorVoid() {
            private var caller: String? = null

            override fun visitElement(element: FirElement) = element.acceptChildren(this)

            // Selected families are functions. For example, the Constructor.kt
            // fixture compares the callbackKind overload selected for each
            // argument. The nested CallbackBuild calls are outside that family.
            override fun visitSimpleFunction(simpleFunction: FirSimpleFunction) {
                val saved = caller
                val source = requireNotNull(simpleFunction.source)
                caller = position(source.startOffset)
                println("def\t$file\t$caller\t${simpleFunction.name}\t${id(simpleFunction.symbol)}")
                visitElement(simpleFunction)
                caller = saved
            }

            override fun visitFunctionCall(functionCall: FirFunctionCall) {
                val source = functionCall.source
                val ref = functionCall.calleeReference
                if (source != null) {
                    val target = if (ref is FirResolvedNamedReference && ref !is FirResolvedErrorReference)
                        id(ref.resolvedSymbol) else "-"
                    val start = position(source.startOffset)
                    val end = position(source.endOffset)
                    println("call\t$file\t$start\t${ref.name}\t$target\t$end\t$caller")
                }
                visitElement(functionCall)
            }
        })
    }
}
