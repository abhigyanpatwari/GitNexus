package conformance

open class BaseRenderer {
    fun render(value: Int) = value
}
class Renderer : BaseRenderer()
fun Renderer.render(value: String) = value

fun inheritedMember(view: Renderer) = view.render(1)
fun inheritedExtension(view: Renderer) = view.render("text")
