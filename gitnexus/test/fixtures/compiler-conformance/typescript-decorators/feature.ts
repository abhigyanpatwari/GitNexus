function mark<T extends abstract new (...args:any[])=>any>(ctor:T,_context:ClassDecoratorContext<T>) { return ctor; }
function method(_value:unknown,_context:ClassMethodDecoratorContext) {}
class A { read(){} }
class B { read(){} }
@mark
export class Controller {
  constructor(public readonly field: B, private same: A) {}
  @method
  execute(){this.field.read();this.same.read();}
}
