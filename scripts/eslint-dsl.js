export default {
        // Keep grammar productions together and use positional captures for the DSL parser.
        files: ['src/application/dsl/{compiler,expression,runtime}.js'],
        rules: {
            'max-lines': ['error', 520], 'max-lines-per-function': ['error', 240],
            'max-statements': ['error', 75], 'max-depth': ['error', 5],
            'prefer-named-capture-group': 'off'
        }
    };
