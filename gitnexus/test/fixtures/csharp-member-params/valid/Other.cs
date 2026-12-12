using System.Collections.Generic;
namespace Other {
    using Catalogue;
    using Alias = Catalogue.T;
    using Wrong = Other.T;
    public class T {}
    public class OtherBox<T> {}
    public class Client {
        public string ConstructedDistinct() => Api.Pick(new List<T>());
        public string ConstructedAlias() => Api.Pick(new List<Alias>());
        public string Distinct(List<T> value) => Api.Pick(value);
        public string AliasMatch(List<Alias> value) => Api.Pick(value);
        public string AliasDistinct(List<Wrong> value) => Api.Pick(value);
    }
}
